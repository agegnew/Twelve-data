// Agent tools. The owner and the bound snapshot are injected by the service and never accepted from the model; model
// arguments are validated with zod, and anything invalid becomes a tool error result rather than an exception.
import { AgentToolName, DecimalStr, Id, Query, type AgentToolTrace, type Bar, type Evidence, type NextCloseEvaluationResponse, type QueryEvaluationResponse } from '@trace/contracts';
import { chartFactsText, D, type ChartFacts } from '@trace/engine';
import { z } from 'zod';
import { ApiError } from '../errors.ts';
import type { Services } from '../routes.ts';
import type { FrozenSnapshot } from '../snapshots.ts';
import type { ToolSpec } from './providers/types.ts';

export const MAX_SNAPSHOT_BARS_FOR_MODEL = 120;
const MAX_LISTED_EVIDENCE = 20;
const LAST_MATCHES = 5;
const MAX_PAGED_EVIDENCE = 1000;

export interface ToolContext {
  owner: string;
  requestId: string;
  frozen: FrozenSnapshot;
  chart: ChartFacts;
  smaPeriod: number;
  rsiPeriod: number;
  services: Services;
  /** The person's network address: evaluations the agent stores are charged to it, as the chart's own are. */
  clientIp?: string;
}

export interface ToolOutcome {
  /** What the model receives (errors are wrapped as {error} by the adapter). */
  output: unknown;
  isError: boolean;
  /** What the UI shows; null for calls that are not a known tool. */
  trace: AgentToolTrace | null;
  /** Evidence ids this call returned to the model (the answer may only reference these). */
  evidenceIds: string[];
}

const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });

const READ_SNAPSHOT: ToolSpec = {
  name: 'readSnapshot',
  description: 'Read the frozen snapshot: instrument, capture time, policy, the latest bars (oldest first) and the fact ledger with exact engine values. Takes no arguments.',
  fields: {},
};
const READ_EVIDENCE: ToolSpec = {
  name: 'readEvidence',
  description: 'Read one evidence record from this snapshot: status, formula id, input bars and exact operands.',
  fields: { evidenceId: { schema: str('Evidence id exactly as returned by a tool, e.g. evd_…'), optional: false } },
};
const EVALUATE_RULE: ToolSpec = {
  name: 'evaluateRule',
  description:
    'Run one rule on this snapshot and get its matches as evidence. kind=sma_cross needs period and direction (up|down). kind=return needs intervals, direction and thresholdPct (nonnegative percent as a decimal string, e.g. "2.5"). kind=prior_high_break needs lookback. fromBarId/toBarId narrow the scope; leave both null for the snapshot search range.',
  fields: {
    kind: { schema: { type: 'string', enum: ['sma_cross', 'return', 'prior_high_break'] }, optional: false },
    period: { schema: int('SMA period, 2-500 (sma_cross).'), optional: true },
    direction: { schema: { type: 'string', enum: ['up', 'down'], description: 'sma_cross and return.' }, optional: true },
    intervals: { schema: int('Bars the return spans, 1-500 (return).'), optional: true },
    thresholdPct: { schema: str('Nonnegative percent threshold as a decimal string (return).'), optional: true },
    lookback: { schema: int('Prior bars whose high must be exceeded, 1-500 (prior_high_break).'), optional: true },
    fromBarId: { schema: str('First bar id of the scope.'), optional: true },
    toBarId: { schema: str('Last bar id of the scope.'), optional: true },
  },
};
const EVALUATE_NEXT_CLOSE: ToolSpec = {
  name: 'evaluateNextClose',
  description:
    'HYPOTHETICAL check: if the next completed bar closed at assumedNextClose, where would it sit against the SMA and would it be a new upward cross? Returns the exact boundary. Use only with a price the person supplied; it is an assumption, never a forecast.',
  fields: {
    anchorBarId: { schema: str('Bar the next bar follows; null for the last completed bar.'), optional: true },
    period: { schema: int('SMA period, 2-500.'), optional: false },
    assumedNextClose: { schema: str('Hypothetical close as a positive decimal string.'), optional: false },
  },
};

export function agentTools(nextCloseAvailable: boolean): ToolSpec[] {
  return nextCloseAvailable ? [READ_SNAPSHOT, READ_EVIDENCE, EVALUATE_RULE, EVALUATE_NEXT_CLOSE] : [READ_SNAPSHOT, READ_EVIDENCE, EVALUATE_RULE];
}

// Models send numbers or numeric strings for decimal fields; both are accepted, exponent forms are not.
const DecimalArg = z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(DecimalStr);
const ReadEvidenceArgs = z.object({ evidenceId: Id });
const EvaluateRuleArgs = z.object({
  kind: z.enum(['sma_cross', 'return', 'prior_high_break']),
  period: z.number().int().nullish(),
  direction: z.enum(['up', 'down']).nullish(),
  intervals: z.number().int().nullish(),
  thresholdPct: DecimalArg.nullish(),
  lookback: z.number().int().nullish(),
  fromBarId: Id.nullish(),
  toBarId: Id.nullish(),
});
const EvaluateNextCloseArgs = z.object({
  anchorBarId: Id.nullish(),
  period: z.number().int().min(2).max(500),
  assumedNextClose: DecimalArg,
});

function invalid(issues: z.ZodError): string {
  return issues.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`)
    .join('; ');
}

function failed(tool: AgentToolTrace['tool'], message: string, input?: Record<string, unknown>): ToolOutcome {
  return { output: message, isError: true, trace: { tool, status: 'failed', evidenceIds: [], ...(input ? { input } : {}), summary: message }, evidenceIds: [] };
}

/**
 * Service errors are our own messages (safe to show) and are passed to the model whole, so it can act on them: the
 * rule work budget's 422 names a scope that fits, and a busy engine's 429 says when to retry. Anything else is
 * reported generically.
 */
function serviceMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'FEATURE_NOT_ENABLED') return 'This capability is not enabled on this server yet.';
    const details = (err.extra.details ?? []).slice(0, 3).map((d) => `${d.field}: ${d.reason}`);
    return details.length ? `${err.message} (${details.join('; ')})` : err.message;
  }
  return 'The service could not run this tool.';
}

function barTime(b: Bar): string {
  return b.time.kind === 'instant' ? b.time.timestamp : b.time.date;
}

function barState(b: Bar): 'settled' | 'forming' | 'provisional' {
  if (b.quality.phase === 'forming') return 'forming';
  return b.quality.phase === 'interval_ended' && b.quality.reconciliation === 'provider_reconciled' ? 'settled' : 'provisional';
}

function endpointOf(e: Evidence): string | null {
  return e.inputBarIds[e.inputBarIds.length - 1] ?? null;
}

function compactEvidence(e: Evidence) {
  return {
    evidenceId: e.id,
    endpointBarId: endpointOf(e),
    status: e.status,
    operands: Object.fromEntries(e.operands.map((o) => [o.name, o.value])),
    ...(e.result ? { result: e.result.value } : {}),
  };
}

function describeQuery(q: Query): string {
  if (q.kind === 'sma_cross') return `SMA${q.period} cross ${q.direction}`;
  if (q.kind === 'return') return `${q.intervals}-bar return ${q.direction === 'up' ? 'above +' : 'below -'}${q.thresholdPct}%`;
  return `break above the prior ${q.lookback}-bar high`;
}

function readSnapshot(ctx: ToolContext): ToolOutcome {
  const { snapshot, bars } = ctx.frozen;
  const shown = bars.slice(-MAX_SNAPSHOT_BARS_FOR_MODEL);
  const synthetic = /synthetic|fixture/i.test(snapshot.series.provider);
  const output = {
    snapshot: {
      id: snapshot.id,
      capturedAt: snapshot.capturedAt,
      cutoffAt: snapshot.cutoffAt,
      barCount: snapshot.barCount,
      policy: snapshot.policy,
      searchRange: snapshot.context.searchRange,
      series: snapshot.series,
      synthetic,
    },
    chart: { smaPeriod: ctx.smaPeriod, rsiPeriod: ctx.rsiPeriod, smaPosition: ctx.chart.sma.position, lastBarForming: ctx.chart.last?.forming ?? null },
    bars: {
      note: `Latest ${shown.length} of ${bars.length} bars, oldest first. Prices are exact decimal strings. state "settled" means ended and provider-reconciled (the bars rules evaluate).`,
      items: shown.map((b) => ({ id: b.id, time: barTime(b), open: b.open, high: b.high, low: b.low, close: b.close, phase: b.quality.phase, state: barState(b) })),
    },
    facts: ctx.chart.ledger.map((f) => ({ id: f.id, label: f.label, value: f.value, unit: f.unit })),
    summary: chartFactsText(ctx.chart, { symbol: snapshot.series.symbol, interval: snapshot.series.interval, source: synthetic ? 'synthetic demo data' : snapshot.series.provider }),
  };
  const summary = `${snapshot.barCount} ${snapshot.series.symbol} ${snapshot.series.interval} bars captured ${snapshot.capturedAt}; ${ctx.chart.ledger.length} engine facts.`;
  return { output, isError: false, trace: { tool: 'readSnapshot', status: 'succeeded', evidenceIds: [], input: {}, summary }, evidenceIds: [] };
}

function readEvidence(args: unknown, ctx: ToolContext): ToolOutcome {
  const parsed = ReadEvidenceArgs.safeParse(args);
  if (!parsed.success) return failed('readEvidence', `Invalid arguments: ${invalid(parsed.error)}`);
  const input = { evidenceId: parsed.data.evidenceId };
  let evidence: Evidence | null;
  try {
    evidence = ctx.services.evaluations.evidence(ctx.owner, input.evidenceId);
  } catch {
    evidence = null;
  }
  // Unknown, foreign-session and other-snapshot evidence are indistinguishable to the model.
  if (!evidence || evidence.snapshotId !== ctx.frozen.snapshot.id) return failed('readEvidence', `Evidence ${input.evidenceId} is not in this snapshot.`, input);
  const output = {
    evidenceId: evidence.id,
    status: evidence.status,
    formulaId: evidence.formulaId,
    endpointBarId: endpointOf(evidence),
    inputBars: { count: evidence.inputBarIds.length, first: evidence.inputBarIds[0] ?? null, last: endpointOf(evidence) },
    operands: evidence.operands,
    result: evidence.result,
    reasons: evidence.reasons,
  };
  const summary = `${evidence.status} at bar ${endpointOf(evidence) ?? 'unknown'} (${evidence.formulaId}, ${evidence.operands.length} operands).`;
  return { output, isError: false, trace: { tool: 'readEvidence', status: 'succeeded', evidenceIds: [evidence.id], input, summary }, evidenceIds: [evidence.id] };
}

function buildQuery(a: z.infer<typeof EvaluateRuleArgs>): { query: Query } | { error: string } {
  const candidate =
    a.kind === 'sma_cross'
      ? { kind: a.kind, period: a.period, direction: a.direction }
      : a.kind === 'return'
        ? { kind: a.kind, intervals: a.intervals, direction: a.direction, thresholdPct: a.thresholdPct }
        : { kind: a.kind, lookback: a.lookback };
  const q = Query.safeParse(candidate);
  return q.success ? { query: q.data } : { error: `Invalid ${a.kind} rule: ${invalid(q.error)}` };
}

async function evaluateRule(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = EvaluateRuleArgs.safeParse(args);
  if (!parsed.success) return failed('evaluateRule', `Invalid arguments: ${invalid(parsed.error)}`);
  const built = buildQuery(parsed.data);
  if ('error' in built) return failed('evaluateRule', built.error);
  const { query } = built;
  const { fromBarId, toBarId } = parsed.data;
  if ((fromBarId == null) !== (toBarId == null)) return failed('evaluateRule', 'Give both fromBarId and toBarId, or neither.', { query });
  const scope = fromBarId && toBarId ? { fromBarId, toBarId } : ctx.frozen.snapshot.context.searchRange;
  if (!scope) return failed('evaluateRule', 'This snapshot has no search range; give fromBarId and toBarId.', { query });
  const input = { query, scope };

  // The compute bound is the evaluation service's own rule work budget (the same one the chart's Run uses), so the
  // agent accepts exactly the rules a person can run; an over-budget rule comes back as a tool error naming a scope
  // that fits.
  let first: QueryEvaluationResponse;
  const evidence: Evidence[] = [];
  try {
    const { policy } = ctx.frozen.snapshot;
    first = await ctx.services.evaluations.evaluate(
      ctx.owner,
      ctx.frozen.snapshot.id,
      { kind: 'query', query, scope, barPolicy: policy.barPolicy, gapPolicy: policy.gapPolicy, limit: 200 },
      ctx.requestId,
      ctx.clientIp,
    );
    evidence.push(...first.evidence);
    let cursor = first.nextCursor;
    while (cursor && evidence.length < MAX_PAGED_EVIDENCE) {
      const page = await ctx.services.evaluations.read(ctx.owner, first.evaluationId, ctx.requestId, cursor, 200);
      if (page.operation !== 'query') break;
      evidence.push(...page.evidence);
      cursor = page.nextCursor;
    }
  } catch (err) {
    return failed('evaluateRule', serviceMessage(err), input);
  }

  const matches = evidence.filter((e) => e.status === 'match');
  const listed = matches.slice(0, MAX_LISTED_EVIDENCE).map((e) => e.id);
  const last = matches.slice(-LAST_MATCHES).map(compactEvidence);
  const s = first.summary;
  const matchCount = s?.matches ?? matches.length;
  const output = {
    evaluationId: first.evaluationId,
    rule: describeQuery(query),
    query,
    scope,
    status: first.status,
    summary: s ?? null,
    matchCount,
    evidenceIds: listed,
    lastMatches: last,
    reasons: first.reasons,
  };
  const summary = `${describeQuery(query)}: ${matchCount} match${matchCount === 1 ? '' : 'es'}${s ? ` in ${s.evaluated} evaluated bars` : ''} (${first.status}).`;
  const returned = [...new Set([...listed, ...last.map((m) => m.evidenceId)])];
  return {
    output,
    isError: false,
    trace: { tool: 'evaluateRule', status: 'succeeded', evidenceIds: listed, input, summary, evaluationId: first.evaluationId, query },
    evidenceIds: returned,
  };
}

async function evaluateNextClose(args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = EvaluateNextCloseArgs.safeParse(args);
  if (!parsed.success) return failed('evaluateNextClose', `Invalid arguments: ${invalid(parsed.error)}`);
  const anchorBarId = parsed.data.anchorBarId ?? ctx.chart.lastSettled?.barId ?? null;
  const input = { anchorBarId, period: parsed.data.period, assumedNextClose: parsed.data.assumedNextClose };
  if (!anchorBarId) return failed('evaluateNextClose', 'This snapshot has no completed, reconciled bar to anchor on.', input);
  if (!new D(input.assumedNextClose).greaterThan(0)) return failed('evaluateNextClose', 'assumedNextClose must be greater than zero.', input);
  let res: NextCloseEvaluationResponse;
  try {
    const { policy } = ctx.frozen.snapshot;
    const raw: unknown = await ctx.services.evaluations.evaluate(
      ctx.owner,
      ctx.frozen.snapshot.id,
      { kind: 'next_close', anchorBarId, period: input.period, assumedNextClose: input.assumedNextClose, barPolicy: 'ended_provider_reconciled', gapPolicy: policy.gapPolicy },
      ctx.requestId,
      ctx.clientIp,
    );
    const r = raw as Partial<NextCloseEvaluationResponse>;
    if (r.operation !== 'next_close' || !r.scenario || !r.evaluationId) return failed('evaluateNextClose', 'The service returned an unexpected result.', input);
    res = r as NextCloseEvaluationResponse;
  } catch (err) {
    return failed('evaluateNextClose', serviceMessage(err), input);
  }
  const sc = res.scenario;
  const ids = res.evidence.map((e) => e.id).slice(0, MAX_LISTED_EVIDENCE);
  const output = {
    evaluationId: res.evaluationId,
    status: res.status,
    hypothetical: true,
    note: 'assumedNextClose is an assumption supplied for this check, not a quote and not a forecast.',
    scenario: sc,
    evidenceIds: ids,
    reasons: res.reasons,
  };
  const summary = `Hypothetical close ${sc.assumedNextClose}: ${sc.positionVsSma} SMA${sc.period}${sc.boundary ? `; above only if > ${sc.boundary}` : ''}; new upward cross: ${sc.newUpwardCross}.`;
  return {
    output,
    isError: false,
    trace: { tool: 'evaluateNextClose', status: 'succeeded', evidenceIds: ids, input, summary, evaluationId: res.evaluationId },
    evidenceIds: ids,
  };
}

export async function runTool(name: string, args: unknown, ctx: ToolContext, available: readonly ToolSpec[]): Promise<ToolOutcome> {
  const known = AgentToolName.safeParse(name);
  if (!known.success || !available.some((t) => t.name === name)) {
    return { output: `Unknown tool "${String(name).slice(0, 64)}".`, isError: true, trace: null, evidenceIds: [] };
  }
  switch (known.data) {
    case 'readSnapshot':
      return readSnapshot(ctx);
    case 'readEvidence':
      return readEvidence(args, ctx);
    case 'evaluateRule':
      return evaluateRule(args, ctx);
    case 'evaluateNextClose':
      return evaluateNextClose(args, ctx);
    default:
      return { output: `Unknown tool "${known.data}".`, isError: true, trace: null, evidenceIds: [] };
  }
}

let nextCloseSupport: boolean | null = null;

/**
 * Whether the evaluation service implements kind "next_close". Probed once per process with an intentionally
 * incomplete body: an implementation rejects it as invalid (nothing is stored); the planned stub answers
 * FEATURE_NOT_ENABLED. Only then is the tool advertised.
 */
export async function nextCloseAvailable(services: Services, owner: string, snapshotId: string, requestId: string): Promise<boolean> {
  if (nextCloseSupport !== null) return nextCloseSupport;
  try {
    await services.evaluations.evaluate(owner, snapshotId, { kind: 'next_close' }, requestId);
    nextCloseSupport = true;
  } catch (err) {
    nextCloseSupport = !(err instanceof ApiError && err.code === 'FEATURE_NOT_ENABLED');
  }
  return nextCloseSupport;
}
