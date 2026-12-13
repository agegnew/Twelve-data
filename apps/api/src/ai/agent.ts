// Ask Trace: a bounded tool-calling turn. The service binds session, investigation, view revision and snapshot before
// any model call, runs every tool itself, and passes the answer through the number firewall before it is returned.
import { randomBytes } from 'node:crypto';
import { AgentTurnRequest, type AgentAction, type AgentDrawing, type AgentFact, type AgentHistoryItem, type AgentToolTrace, type AgentTurnListResponse, type AgentTurnResponse, type Indicator, type Investigation } from '@trace/contracts';
import { bollingerFactPrefix, describeChart, type ChartFacts } from '@trace/engine';
import type { FastifyBaseLogger } from 'fastify';
import { ApiError, notFound, parseOr400 } from '../errors.ts';
import { nowIso } from '../ids.ts';
import type { Services } from '../routes.ts';
import type { FrozenSnapshot } from '../snapshots.ts';
import { chargeAll, WindowBudget, type BudgetCharge } from './budget.ts';
import { applyNumberFirewall, ReferenceNumbers } from './numberFirewall.ts';
import { buildSystemPrompt, MAX_TOOL_CALLS, UNSUPPORTED_MARKER, wrapQuestion } from './prompt.ts';
import { normalizePhone, spokenDigits } from '../phone/numbers.ts';
import { extractActions } from './chartActions.ts';
import { chartRead, extractDrawings, levelFacts } from './chartDraw.ts';
import { providerAdapter, toProviderFailure } from './providers/index.ts';
import type { HistoryTurn, ToolResult } from './providers/types.ts';
import { agentTools, nextCloseAvailable, runTool, type ToolContext } from './tools.ts';

export interface AgentLimits {
  maxToolCalls: number;
  turnDeadlineMs: number;
  stepTimeoutMs: number;
  /** Provider calls per turn: tool steps plus the final text step, with slack for empty steps. */
  maxSteps: number;
}

export const DEFAULT_AGENT_LIMITS: AgentLimits = { maxToolCalls: MAX_TOOL_CALLS, turnDeadlineMs: 45_000, stepTimeoutMs: 20_000, maxSteps: MAX_TOOL_CALLS + 2 };

let limitsOverride: Partial<AgentLimits> | null = null;

/** Test seam: shorten deadlines so timeout handling can be exercised quickly. Pass null to restore the defaults. */
export function setAgentLimitsForTests(limits: Partial<AgentLimits> | null): void {
  limitsOverride = limits;
}

const MAX_ANSWER_CHARS = 4000;
const MAX_EVIDENCE_IDS = 20;
const LIST_LIMIT = 20;
const RSI_PERIOD = 14;
const DEFAULT_SMA = 20;
const EXTRA_INDICATORS: Indicator[] = [
  { kind: 'ema', period: 50 },
  { kind: 'bbands', period: 20, k: '2' },
];
const EVIDENCE_REF = /\bevd_[A-Za-z0-9]{4,64}\b/g;
const HOUR_MS = 60 * 60_000;
/** What a turn the person stopped (or whose connection dropped) records instead of an answer. */
export const CANCELLED_ANSWER = 'Cancelled: the question was stopped before an answer arrived.';

/** The fact-id key the engine gives an indicator, so two spellings of one indicator (k "2" and "2.0") are one entry. */
function factKey(i: Indicator): string {
  return i.kind === 'bbands' ? bollingerFactPrefix(i.period, i.k) : `${i.kind}${i.period}`;
}

interface TurnRow {
  id: string;
  created_at: string;
  message: string;
  tool_trace_json: string;
}

function smaPeriodOf(inv: Investigation): number {
  const q = inv.view.query;
  if (q?.kind === 'sma_cross') return q.period;
  const sma = inv.view.indicators.find((i) => i.kind === 'sma');
  return sma?.period ?? DEFAULT_SMA;
}

/** Providers need alternating turns that start with the person and end with the analyst before the new question. */
export function normalizeHistory(items: readonly AgentHistoryItem[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  for (const item of items) {
    const text = item.text.trim();
    if (!text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === item.role) prev.text = `${prev.text}\n\n${text}`;
    else out.push({ role: item.role, text });
  }
  while (out[0]?.role === 'assistant') out.shift();
  if (out[out.length - 1]?.role === 'user') out.pop();
  return out.map((t) => (t.role === 'user' ? { role: 'user', text: wrapQuestion(t.text) } : t));
}

/**
 * A phone number the person gave (now or earlier in the conversation) is theirs to hear back: the answer may say
 * "the number ending 3456" without the number check flagging 3456 as an unsourced market value. Only the number
 * itself and its last four digits count, and only for runs of digits that read as an international number.
 */
export function addPhoneReferences(refs: ReferenceNumbers, personText: string): void {
  const text = spokenDigits(personText);
  for (const m of text.matchAll(/(?:\+|00)?\d[\d\s().-]{6,20}\d/g)) {
    const digits = m[0].replace(/[^\d+]/g, '');
    const e164 = normalizePhone(digits) ?? normalizePhone(`+${digits.replace(/^\+/, '')}`);
    const local = /^0\d{8,10}$/.test(digits);
    if (!e164 && !local) continue;
    const all = (e164 ?? digits).replace(/\D/g, '');
    refs.add(all.slice(-4));
  }
}

function timeoutError(): Error {
  const err = new Error('deadline');
  err.name = 'TimeoutError';
  return err;
}

/** Guarantees the deadline (and a client cancel) even if an adapter ignores its signal. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(timeoutError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(timeoutError());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function capAnswer(text: string): string {
  return text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS - 1)}…` : text;
}

export class AgentService {
  /** Questions per session per hour. */
  private readonly sessionBudget = new WindowBudget(HOUR_MS);
  /** describeChart is pure and snapshots are immutable, so facts are cached per snapshot and SMA period. */
  private readonly chartCache = new Map<string, ChartFacts>();

  constructor(
    private readonly s: Services,
    private readonly limits: AgentLimits = DEFAULT_AGENT_LIMITS,
  ) {}

  /**
   * One bounded turn. `clientSignal` aborts when the person's connection closes before the reply is sent: provider
   * calls are aborted, no further step or tool runs, and the turn is recorded as cancelled. `clientIp` is charged to
   * the per-IP budget of the operator-shared keys (a turn on the person's own key does not use it).
   */
  async turn(owner: string, body: unknown, requestId: string, log?: FastifyBaseLogger, clientSignal?: AbortSignal, clientIp?: string): Promise<AgentTurnResponse> {
    const req = parseOr400(AgentTurnRequest, body);

    // Bind in order: owner -> investigation -> view revision -> snapshot of that investigation -> provider -> budget.
    const inv = this.s.investigations.get(owner, req.investigationId);
    if (inv.viewRevision !== req.expectedViewRevision) {
      throw new ApiError('STALE_VIEW_REVISION', 'The investigation changed. Reload its current state before asking.', {
        currentViewRevision: inv.viewRevision,
        details: [{ field: 'expectedViewRevision', reason: `Expected ${req.expectedViewRevision}; current revision is ${inv.viewRevision}.` }],
      });
    }
    const frozen = this.s.snapshots.load(owner, req.snapshotId);
    if (frozen.snapshot.investigationId !== inv.id) throw notFound('Snapshot');
    const ai = this.s.aiSettings.resolve(owner);
    if (!ai.model) throw new ApiError('AI_NOT_CONFIGURED', 'Choose a model in Settings first.');
    // An operator-shared key runs only allowed models and draws on a per-IP and a global hourly budget; all budgets are
    // charged together or not at all.
    if (ai.keySource === 'server') await this.s.aiSettings.assertServerModel(ai.provider, ai.model);
    const charges: BudgetCharge[] = [{ budget: this.sessionBudget, key: owner, limit: this.s.config.ai.turnsPerHour }];
    if (ai.keySource === 'server') charges.push(...this.s.aiSettings.serverCharges(ai.provider, clientIp));
    const refused = chargeAll(charges);
    if (refused) {
      if (refused.budget !== this.sessionBudget) throw this.s.aiSettings.sharedKeyRefusal(refused, ai.provider);
      throw new ApiError('RATE_LIMITED', `This session reached its limit of ${refused.limit} questions per hour.`, {
        retryAfterSeconds: Math.max(30, refused.budget.retryAfterSeconds(refused.key)),
      });
    }

    const started = Date.now();
    const smaPeriod = smaPeriodOf(inv);
    const chart = this.chartFacts(frozen, inv, smaPeriod);
    // Observed levels (swing highs/lows, recent range) with exact gaps, so price questions need no tool call.
    const ledger: AgentFact[] = [...chart.ledger, ...levelFacts(frozen.snapshot.id, frozen.bars, frozen.snapshot.series.currency)];
    const selectedEvidenceId = this.selectedEvidence(owner, req.selectedEvidenceId, frozen.snapshot.id);
    const nextClose = await nextCloseAvailable(this.s, owner, frozen.snapshot.id, requestId);
    const tools = agentTools(nextClose);
    const system = buildSystemPrompt({ snapshot: frozen.snapshot, ledger, smaPeriod, selectedEvidenceId, nextCloseAvailable: nextClose, read: chartRead(frozen.bars, ledger), onChart: req.onChart ?? [] });
    const ctx: ToolContext = { owner, requestId, frozen, chart, smaPeriod, rsiPeriod: RSI_PERIOD, services: this.s, ...(clientIp ? { clientIp } : {}) };

    const onChartText = (req.onChart ?? []).join('\n');
    // What the person said before in this conversation (never the assistant's text): phone numbers given a turn ago.
    const personEarlier = (req.history ?? []).filter((h) => h.role === 'user').map((h) => h.text).join('\n');
    const references = this.references(owner, inv.id, `${req.message}\n${onChartText}`, ledger, frozen, smaPeriod, chart.indicators);
    addPhoneReferences(references, `${req.message}\n${personEarlier}`);
    const trace: AgentToolTrace[] = [];
    const toolLatencyMs: number[] = [];
    const returned: string[] = [];
    let status: AgentTurnResponse['status'] = 'answered';
    let text = '';
    let truncated = false;
    let failure: string | null = null;
    let finished = false;

    const limits: AgentLimits = { ...this.limits, ...limitsOverride };
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), limits.turnDeadlineMs);
    const cancelled = () => clientSignal?.aborted === true;
    try {
      const conversation = providerAdapter(ai.provider).startConversation({
        apiKey: ai.apiKey,
        model: ai.model,
        history: normalizeHistory(req.history),
        userMessage: wrapQuestion(req.message),
        timeoutMs: limits.stepTimeoutMs,
        maxRetries: 1,
        fast: req.fast === true,
      });
      let used = 0;
      for (let step = 0; step < limits.maxSteps && !finished && !cancelled(); step++) {
        const toolChoice = used < limits.maxToolCalls ? 'auto' : 'none';
        const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(limits.stepTimeoutMs), ...(clientSignal ? [clientSignal] : [])]);
        const result = await raceAbort(conversation.step({ system, tools, toolChoice, signal }), signal);
        if (result.refused) {
          status = 'unavailable';
          failure = 'The model declined this request.';
          break;
        }
        if (result.toolCalls.length === 0 || toolChoice === 'none') {
          text = result.text;
          truncated = result.truncated;
          finished = true;
          break;
        }
        const outputs: ToolResult[] = [];
        for (const call of result.toolCalls) {
          if (cancelled()) break;
          if (used >= limits.maxToolCalls) {
            outputs.push({ id: call.id, name: call.name, output: 'tool budget exhausted', isError: true });
            continue;
          }
          used += 1;
          const t0 = Date.now();
          const outcome = await runTool(call.name, call.args, ctx, tools);
          if (outcome.trace) {
            trace.push(outcome.trace);
            toolLatencyMs.push(Date.now() - t0);
          }
          for (const id of outcome.evidenceIds) if (!returned.includes(id)) returned.push(id);
          if (!outcome.isError) references.addJson(outcome.output);
          outputs.push({ id: call.id, name: call.name, output: outcome.output, isError: outcome.isError });
        }
        if (cancelled()) break;
        conversation.addToolResults(outputs);
      }
      if (!finished && status === 'answered') {
        status = 'unavailable';
        failure = 'The model did not finish its answer.';
      }
    } catch (err) {
      const timeoutSeconds = Math.ceil((deadline.signal.aborted ? limits.turnDeadlineMs : limits.stepTimeoutMs) / 1000);
      const f = toProviderFailure(err, { provider: ai.provider, apiKey: ai.apiKey, timeoutSeconds });
      if (!cancelled()) log?.warn({ provider: ai.provider, model: ai.model, kind: f.kind, status: f.status }, 'agent turn: provider failure');
      status = 'unavailable';
      failure = f.message;
    } finally {
      clearTimeout(timer);
    }
    // Stopped before the answer was complete: no partial answer is kept, and the turn is recorded as cancelled (the
    // contract's status set has no "cancelled", so it is "unavailable" with an explicit cancellation message).
    if (cancelled() && !finished) {
      log?.info({ provider: ai.provider, model: ai.model }, 'agent turn: cancelled by the client');
      status = 'unavailable';
      failure = CANCELLED_ANSWER;
      text = '';
    }

    let answer = text.trim();
    let drawings: AgentDrawing[] = [];
    let clearDrawings = false;
    let actions: AgentAction[] = [];
    if (status === 'answered') {
      const drawCtx = { ledger, bars: frozen.bars, index: frozen.index, message: `${req.message}\n${onChartText}`, personEarlier };
      const acted = extractActions(answer, drawCtx);
      answer = acted.text;
      actions = acted.actions;
      const drawn = extractDrawings(answer, drawCtx);
      answer = drawn.text;
      drawings = drawn.drawings;
      clearDrawings = drawn.clear;
    }
    if (status === 'answered' && answer.includes(UNSUPPORTED_MARKER)) {
      status = 'unsupported';
      answer = answer.split(UNSUPPORTED_MARKER).join('').trim();
    }
    if (status !== 'unavailable' && !answer) {
      status = 'unavailable';
      failure = 'The model returned no answer.';
    }

    let facts: AgentFact[] = [];
    let numberCheck: AgentTurnResponse['numberCheck'] = { verified: 0, total: 0, unverified: [] };
    if (status !== 'unavailable') {
      // The firewall cuts the answer to the length shown and counts numbers only in that text, so its regexes never
      // run on an unbounded model output and numberCheck describes exactly what the person reads.
      const note = truncated ? "\n\n(The answer was cut off at the model's length limit.)" : '';
      const fw = applyNumberFirewall({
        answer,
        ledger,
        references,
        aliases: { [`sma${smaPeriod}`]: 'sma', [`rsi${RSI_PERIOD}`]: 'rsi' },
        maxChars: MAX_ANSWER_CHARS - note.length,
      });
      if (fw.answer) {
        answer = `${fw.answer}${note}`;
        facts = fw.facts;
        numberCheck = fw.numberCheck;
      } else {
        status = 'unavailable';
        failure = 'The model returned no usable answer.';
      }
    }
    if (status === 'unavailable') answer = failure ?? 'The analyst is unavailable right now.';
    answer = capAnswer(answer);

    const cited = [...new Set(answer.match(EVIDENCE_REF) ?? [])].filter((id) => returned.includes(id));
    const evidenceIds = (cited.length ? cited : returned).slice(0, MAX_EVIDENCE_IDS);
    const current = this.currentViewRevision(owner, inv.id);

    const response: AgentTurnResponse = {
      requestId,
      snapshotId: frozen.snapshot.id,
      viewRevision: req.expectedViewRevision,
      status,
      answer,
      evidenceIds,
      toolTrace: trace,
      needsOriginalView: current !== req.expectedViewRevision,
      turnId: `trn_${randomBytes(10).toString('hex')}`,
      provider: ai.provider,
      model: ai.model,
      latencyMs: Date.now() - started,
      toolLatencyMs,
      ...(drawings.length ? { drawings } : {}),
      ...(clearDrawings ? { clearDrawings: true } : {}),
      ...(actions.length ? { actions } : {}),
      facts,
      numberCheck,
    };
    this.persist(owner, inv.id, req.message, response);
    return response;
  }

  /** This session's last turns for one investigation, newest last. */
  list(owner: string, investigationId: string, requestId: string): AgentTurnListResponse {
    this.s.investigations.get(owner, investigationId);
    const turns = this.recentRows(owner, investigationId)
      .reverse()
      .map((r) => ({ turnId: r.id, createdAt: r.created_at, message: r.message, response: JSON.parse(r.tool_trace_json) as AgentTurnResponse }));
    return { requestId, turns };
  }

  private recentRows(owner: string, investigationId: string): TurnRow[] {
    return this.s.db
      .prepare('SELECT id, created_at, message, tool_trace_json FROM agent_turns WHERE owner_session_id = ? AND investigation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(owner, investigationId, LIST_LIMIT) as TurnRow[];
  }

  private persist(owner: string, investigationId: string, message: string, r: AgentTurnResponse): void {
    // The full response is stored so the conversation can be restored exactly; no key or prompt is ever stored.
    this.s.db
      .prepare('INSERT INTO agent_turns (id, owner_session_id, investigation_id, snapshot_id, view_revision, provider, model, status, message, answer, tool_trace_json, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.turnId, owner, investigationId, r.snapshotId, r.viewRevision, r.provider, r.model, r.status, message, r.answer, JSON.stringify(r), r.latencyMs, nowIso());
  }

  private currentViewRevision(owner: string, investigationId: string): number | null {
    try {
      return this.s.investigations.get(owner, investigationId).viewRevision;
    } catch {
      return null;
    }
  }

  /** The selected evidence is mentioned to the model only when it belongs to the bound snapshot. */
  private selectedEvidence(owner: string, id: string | null, snapshotId: string): string | null {
    if (!id) return null;
    try {
      return this.s.evaluations.evidence(owner, id).snapshotId === snapshotId ? id : null;
    } catch {
      return null;
    }
  }

  private chartFacts(frozen: FrozenSnapshot, inv: Investigation, smaPeriod: number): ChartFacts & { indicators: Indicator[] } {
    // One entry per engine fact id: an always-on extra is dropped when the view already has the same indicator, even
    // when written differently (Bollinger k "2" vs "2.0"), so the ledger never holds two facts with one id. The chart
    // SMA and RSI already have their own facts (sma, rsi).
    const seen = new Set<string>([`sma${smaPeriod}`, `rsi${RSI_PERIOD}`]);
    const indicators: Indicator[] = [];
    for (const i of [...inv.view.indicators, ...EXTRA_INDICATORS]) {
      const k = factKey(i);
      if (seen.has(k)) continue;
      seen.add(k);
      indicators.push(i);
    }
    const key = `${frozen.snapshot.id}:${smaPeriod}:${JSON.stringify(indicators)}`;
    const hit = this.chartCache.get(key);
    if (hit) return { ...hit, indicators };
    const facts = describeChart({
      bars: frozen.bars,
      unit: frozen.snapshot.series.currency,
      smaPeriod,
      rsiPeriod: RSI_PERIOD,
      policy: frozen.snapshot.policy,
      maxEvents: 5,
      indicators,
    });
    this.chartCache.set(key, facts);
    if (this.chartCache.size > 32) this.chartCache.delete(this.chartCache.keys().next().value as string);
    return { ...facts, indicators };
  }

  /**
   * Numbers an answer may quote besides tool results: the question, the fact values, earlier facts, the snapshot's bar
   * count, and the parameters of the indicators this turn computed (checked only where the answer names a parameter,
   * e.g. "SMA 20" or "Bollinger(20, 2)"). Fact labels are not a source: their digits are names, not values.
   */
  private references(
    owner: string,
    investigationId: string,
    message: string,
    ledger: readonly AgentFact[],
    frozen: FrozenSnapshot,
    smaPeriod: number,
    indicators: readonly Indicator[],
  ): ReferenceNumbers {
    const refs = new ReferenceNumbers();
    refs.addLoose(message);
    // A spoken number ("zero five four …") counts as the digits it says.
    refs.addLoose(spokenDigits(message));
    for (const f of ledger) refs.add(f.value);
    refs.add(frozen.snapshot.barCount);
    refs.addParam('sma', smaPeriod);
    refs.addParam('rsi', RSI_PERIOD);
    for (const i of indicators) {
      if (i.kind === 'bbands') {
        refs.addParam('bb', i.period);
        refs.addParam('bbk', i.k);
      } else refs.addParam(i.kind, i.period);
    }
    for (const row of this.recentRows(owner, investigationId)) {
      try {
        for (const f of (JSON.parse(row.tool_trace_json) as AgentTurnResponse).facts ?? []) refs.add(f.value);
      } catch {
        // A malformed stored row only loses earlier references.
      }
    }
    return refs;
  }
}
