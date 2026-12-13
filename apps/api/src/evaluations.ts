import {
  EvaluationKind,
  NextCloseEvaluationRequest,
  QueryEvaluationRequest,
  type CollectionStatus,
  type Evidence,
  type NextCloseEvaluationResponse,
  type Operand,
  type OutcomesResponse,
  type Query,
  type QueryEvaluationResponse,
} from '@trace/contracts';
import { ENGINE_VERSION, evaluateQuery, forwardOutcomes, NEXT_CLOSE_FORMULA_ID, nextCloseScenario, parseDecimal, queryHashInput } from '@trace/engine';
import { z } from 'zod';
import type { EngineGate, StoredWriteBudget } from './auth.ts';
import type { Db, StorageGuard } from './db.ts';
import { ApiError, notFound, parseOr400 } from './errors.ts';
import { newId, nowIso, sha256Hex } from './ids.ts';
import { writeKey, type FrozenSnapshot, type SnapshotService } from './snapshots.ts';

/** Match evidence stored per rule evaluation. When there are more matches, the newest are kept (summary keeps the total). */
export const MAX_STORED_MATCHES = 1000;
/** Stored evaluations per session. Repeating an already stored request is always answered and never counts. */
export const MAX_EVALUATIONS_PER_SESSION = 300;
/** Stored evidence rows per session (checked before each new evaluation; one evaluation adds at most 1,000). */
export const MAX_EVIDENCE_PER_SESSION = 20_000;
/**
 * Per-request ceiling on rule work, in bars read (see ruleWork). The engine reads each bar of the scope and its warm-up
 * a constant number of times, so work is linear: every request within the hard caps (a snapshot holds at most 5,000
 * bars, lookback at most 500, so at most 5,500 bars) fits. This is defence in depth only; the EngineGate bounds CPU.
 */
export const RULE_WORK_BUDGET = 10_000;

/**
 * Bars a rule evaluation reads over scope [fromIndex, toIndex]: the endpoints plus up to `lookback` warm-up bars before
 * them. The engine is linear in this (sliding sums, a monotonic deque, O(1) range checks per endpoint).
 */
export function ruleWork(query: Query, fromIndex: number, toIndex: number): { units: number; lookback: number; endpoints: number; warmup: number } {
  const lookback = query.kind === 'sma_cross' ? query.period : query.kind === 'return' ? query.intervals : query.lookback;
  const endpoints = Math.max(0, toIndex - fromIndex + 1);
  const warmup = endpoints > 0 ? Math.min(lookback, Math.max(0, fromIndex)) : 0;
  return { units: endpoints + warmup, lookback, endpoints, warmup };
}

export interface EvaluationServiceOptions {
  /** Bounds engine time on the event loop; new computations are refused with 429 while it is saturated. */
  gate?: EngineGate;
  /** Refuses new stored evaluations once the database reaches its size ceiling. */
  storage?: StorageGuard;
  /** Per-address ceilings on new stored rows and bytes (charged only for new results, never for repeats). */
  writes?: StoredWriteBudget;
  maxEvaluationsPerSession?: number;
  maxEvidencePerSession?: number;
  ruleWorkBudget?: number;
  /** Match evidence kept per evaluation (default MAX_STORED_MATCHES); tests lower it. */
  maxStoredMatches?: number;
}
const OUTCOMES_NOTE = 'Observed in the frozen snapshot after each match. Not a forecast.';
/**
 * Engine versions whose truncated evaluations kept the FIRST stored matches (newer ones keep the newest). Their stored
 * results stay readable by id, so the outcomes note must describe them by the rule they were stored under.
 */
const FIRST_MATCHES_ENGINE_VERSIONS: ReadonlySet<string> = new Set(['trace-engine-0.1.0']);
export const DEFAULT_OUTCOME_HORIZONS: readonly number[] = [5, 10, 20];

/** Every stored evaluation answers with one of these shapes (discriminated by `operation`). */
export type EvaluationResponse = QueryEvaluationResponse | NextCloseEvaluationResponse;
/** Request bodies as callers may write them (policies, limit and cursor may be omitted). */
export type QueryEvaluationInput = z.input<typeof QueryEvaluationRequest>;
export type NextCloseEvaluationInput = z.input<typeof NextCloseEvaluationRequest>;

/** `?horizons=5,10,20`: 1 to 5 distinct horizons, each 1..500 bars, returned ascending. */
export const OutcomesQuery = z.object({
  horizons: z
    .string()
    .max(64)
    .regex(/^\d{1,3}(,\d{1,3}){0,4}$/, 'Expected 1 to 5 comma-separated whole numbers of bars, e.g. 5,10,20.')
    .optional()
    .transform((s) => (s === undefined ? [...DEFAULT_OUTCOME_HORIZONS] : [...new Set(s.split(',').map(Number))].sort((a, b) => a - b)))
    .pipe(z.array(z.number().int().min(1).max(500)).min(1).max(5)),
});

// Stored response_json. The request envelope (requestId) and the evidence payloads are not stored here: evidence
// lives in its own immutable rows so GET /evidence/:id resolves it independently.
type StoredQuery = Omit<QueryEvaluationResponse, 'requestId' | 'evidence' | 'matches' | 'nextCursor'> & { matchIds: string[] };
type StoredNextClose = Omit<NextCloseEvaluationResponse, 'requestId' | 'evidence'> & { evidenceIds: string[] };
type Stored = StoredQuery | StoredNextClose;

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const m = /^o(\d{1,6})$/.exec(cursor);
  if (!m) throw new ApiError('INVALID_REQUEST', 'Invalid cursor.', { details: [{ field: 'cursor', reason: 'Not a cursor issued by this API.' }] });
  return Number(m[1]);
}

export class EvaluationService {
  constructor(
    private readonly db: Db,
    private readonly snapshots: SnapshotService,
    private readonly opts: EvaluationServiceOptions = {},
  ) {}

  /**
   * Deterministic, snapshot-bound evaluation. The same snapshot + normalized operation + engine version reuses the
   * stored result (same evaluationId and evidence), so repeating a request never creates a second answer.
   * `address` is the caller's network address for the per-address write budget (without one, the owner session is
   * charged); repeats of a stored result are never charged.
   */
  evaluate(owner: string, snapshotId: string, body: QueryEvaluationInput, requestId: string, address?: string): QueryEvaluationResponse;
  evaluate(owner: string, snapshotId: string, body: NextCloseEvaluationInput, requestId: string, address?: string): NextCloseEvaluationResponse;
  evaluate(owner: string, snapshotId: string, body: unknown, requestId: string, address?: string): EvaluationResponse;
  evaluate(owner: string, snapshotId: string, body: unknown, requestId: string, address?: string): EvaluationResponse {
    // Ownership first: a foreign or unknown snapshot is a non-disclosing 404 whatever the body says.
    const frozen = this.snapshots.load(owner, snapshotId);
    const kind = EvaluationKind.safeParse((body as { kind?: unknown } | null)?.kind);
    if (!kind.success) throw new ApiError('INVALID_REQUEST', 'Unknown evaluation kind.', { details: [{ field: 'kind', reason: 'Expected query, claim, next_close, sensitivity or comparison.' }] });
    const writer = writeKey(owner, address);
    switch (kind.data) {
      case 'query':
        return this.evaluateRule(owner, snapshotId, frozen, body, requestId, writer);
      case 'next_close':
        return this.evaluateNextClose(owner, snapshotId, frozen, body, requestId, writer);
      default:
        throw new ApiError('FEATURE_NOT_ENABLED', `Evaluation kind "${kind.data}" is planned but not enabled yet.`);
    }
  }

  /** Reads an owned immutable evaluation with a fresh request envelope. `cursor`/`limit` page query evidence only. */
  read(owner: string, evaluationId: string, requestId: string, cursor?: string, limit = 100): EvaluationResponse {
    const stored = this.loadStored(owner, evaluationId);
    if (stored.operation === 'next_close') return this.nextCloseResponse(stored, this.evidenceByIds(owner, stored.evidenceIds), requestId);
    const offset = decodeCursor(cursor);
    const ids = stored.matchIds.slice(offset, offset + limit);
    return this.queryPage(stored, this.evidenceByIds(owner, ids), requestId, offset);
  }

  evidence(owner: string, evidenceId: string): Evidence {
    const row = this.db.prepare('SELECT payload_json FROM evidence WHERE id = ? AND owner_session_id = ?').get(evidenceId, owner) as { payload_json: string } | undefined;
    if (!row) throw notFound('Evidence');
    return JSON.parse(row.payload_json) as Evidence;
  }

  /**
   * "What happened next" for a rule evaluation: observed forward returns after each stored match, computed only from
   * the evaluation's frozen snapshot under its own policy. Recomputed on read; the inputs are immutable.
   */
  outcomes(owner: string, evaluationId: string, requestId: string, horizons: readonly number[] = DEFAULT_OUTCOME_HORIZONS): OutcomesResponse {
    const stored = this.loadStored(owner, evaluationId);
    if (stored.operation !== 'query') {
      throw new ApiError('UNSUPPORTED_OPERATION', 'Outcomes follow observed rule matches; a next-close scenario is hypothetical and has none.');
    }
    const frozen = this.snapshots.load(owner, stored.snapshotId);
    const matches = this.evidenceByIds(owner, stored.matchIds);
    // Every rule family's input window ends at its endpoint, so the last input bar is the matched bar.
    const endpointBarIds = matches.map((e) => e.inputBarIds[e.inputBarIds.length - 1] ?? '');
    const indices = endpointBarIds.map((id) => frozen.index.get(id) ?? -1);
    const { perEndpoint, summary } = forwardOutcomes(frozen.bars, indices, horizons, stored.policy);
    const truncated = stored.reasons.includes('MATCH_EVIDENCE_TRUNCATED');
    const total = stored.summary?.matches;
    const kept = FIRST_MATCHES_ENGINE_VERSIONS.has(stored.engineVersion) ? 'first' : 'newest';
    return {
      requestId,
      evaluationId: stored.evaluationId,
      snapshotId: stored.snapshotId,
      engineVersion: ENGINE_VERSION,
      horizons: summary,
      endpoints: matches.map((e, i) => ({ evidenceId: e.id, endpointBarId: endpointBarIds[i]!, returns: perEndpoint[i]! })),
      note: truncated
        ? `${OUTCOMES_NOTE} Covers the ${kept} ${stored.matchIds.length} stored matches${total !== undefined ? ` of ${total}` : ''}.`
        : OUTCOMES_NOTE,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------

  private evaluateRule(owner: string, snapshotId: string, frozen: FrozenSnapshot, body: unknown, requestId: string, writer: string): QueryEvaluationResponse {
    const req = parseOr400(QueryEvaluationRequest, body);
    const fromIndex = frozen.index.get(req.scope.fromBarId);
    const toIndex = frozen.index.get(req.scope.toBarId);
    if (fromIndex === undefined || toIndex === undefined || fromIndex > toIndex) {
      throw new ApiError('UNSUPPORTED_OPERATION', 'The scope must name bars inside this snapshot, in order.', { details: [{ field: 'scope', reason: 'Bars not found in snapshot or reversed.' }] });
    }
    const policy = { barPolicy: req.barPolicy, gapPolicy: req.gapPolicy };
    // Normalized operation: defaults explicit, pagination (limit/cursor) excluded (DOMAIN_MODEL §6).
    const operation = { kind: 'query', query: req.query, scope: req.scope, barPolicy: req.barPolicy, gapPolicy: req.gapPolicy };
    const queryHash = this.queryHash(snapshotId, operation);

    const cachedId = this.cachedId(owner, snapshotId, queryHash);
    if (cachedId) {
      const stored = this.loadStored(owner, cachedId);
      if (stored.operation !== 'query') throw new ApiError('INTERNAL', 'Stored evaluation does not match its identity.');
      const offset = decodeCursor(req.cursor);
      return this.queryPage(stored, this.evidenceByIds(owner, stored.matchIds.slice(offset, offset + req.limit)), requestId, offset);
    }

    this.assertCanStore(owner);
    this.assertWithinBudget(req.query, fromIndex, toIndex);
    this.opts.writes?.check('evaluation', writer);
    const run = () => evaluateQuery({ bars: frozen.bars, query: req.query, scope: { fromIndex, toIndex }, policy, unit: frozen.snapshot.series.currency });
    const result = this.opts.gate ? this.opts.gate.run(run) : run();
    const evaluationId = newId('evl');
    const matched = result.endpoints.filter((e) => e.status === 'match');
    // Over the cap, the newest matches are kept: the latest match is the one people act on (the chart selects it and
    // live watch compares against it). summary.matches keeps the full count.
    const maxStored = Math.max(1, this.opts.maxStoredMatches ?? MAX_STORED_MATCHES);
    const truncated = matched.length > maxStored;
    const reasons = truncated ? [...result.reasons.slice(0, 19), 'MATCH_EVIDENCE_TRUNCATED'] : result.reasons.slice(0, 20);
    const evidence: Evidence[] = matched.slice(-maxStored).map((e) => ({
      id: newId('evd'),
      snapshotId,
      queryHash,
      status: e.status,
      inputBarIds: e.inputBarIds,
      operands: e.operands,
      formulaId: e.formulaId,
      result: e.result ?? null,
      reasons: e.reasons,
    }));
    const stored: StoredQuery = {
      evaluationId,
      snapshotId,
      dataRevision: frozen.snapshot.dataRevision,
      engineVersion: ENGINE_VERSION,
      queryHash,
      status: result.status,
      policy,
      reasons,
      operation: 'query',
      summary: result.summary,
      matchIds: evidence.map((e) => e.id),
    };
    this.persist(owner, snapshotId, 'query', queryHash, result.status, operation, stored, evidence, writer);
    const offset = decodeCursor(req.cursor);
    return this.queryPage(stored, evidence.slice(offset, offset + req.limit), requestId, offset);
  }

  /**
   * F09 (DOMAIN_MODEL §7): a hypothetical next completed close tested against the frozen bars. The assumed price is
   * an input to this calculation only; it is never written into bars, the snapshot or any series.
   */
  private evaluateNextClose(owner: string, snapshotId: string, frozen: FrozenSnapshot, body: unknown, requestId: string, writer: string): NextCloseEvaluationResponse {
    const req = parseOr400(NextCloseEvaluationRequest, body);
    const anchorIndex = frozen.index.get(req.anchorBarId);
    const assumed = parseDecimal(req.assumedNextClose);
    const details: Array<{ field: string; reason: string }> = [];
    if (anchorIndex === undefined) details.push({ field: 'anchorBarId', reason: 'Not a bar in this snapshot.' });
    if (assumed === null || !assumed.greaterThan(0)) details.push({ field: 'assumedNextClose', reason: 'Must be a decimal greater than 0.' });
    if (anchorIndex === undefined || details.length) throw new ApiError('INVALID_REQUEST', 'The scenario does not fit this snapshot.', { details });

    const policy = { barPolicy: req.barPolicy, gapPolicy: req.gapPolicy };
    const operation = { kind: 'next_close', anchorBarId: req.anchorBarId, period: req.period, assumedNextClose: req.assumedNextClose, barPolicy: req.barPolicy, gapPolicy: req.gapPolicy };
    const queryHash = this.queryHash(snapshotId, operation);

    const cachedId = this.cachedId(owner, snapshotId, queryHash);
    if (cachedId) {
      const stored = this.loadStored(owner, cachedId);
      if (stored.operation !== 'next_close') throw new ApiError('INTERNAL', 'Stored evaluation does not match its identity.');
      return this.nextCloseResponse(stored, this.evidenceByIds(owner, stored.evidenceIds), requestId);
    }

    this.assertCanStore(owner);
    this.opts.writes?.check('evaluation', writer);
    const { status, scenario } = nextCloseScenario({ bars: frozen.bars, anchorIndex, period: req.period, assumedNextClose: req.assumedNextClose, gapPolicy: req.gapPolicy });
    const unit = frozen.snapshot.series.currency;
    const operands: Operand[] = [];
    const operand = (name: string, value: string | null) => {
      if (value !== null) operands.push({ name, value, unit });
    };
    operand(`preceding${req.period - 1}Sum`, scenario.precedingSum);
    operand('assumedNextClose', scenario.assumedNextClose);
    operand('hypotheticalSma', scenario.hypotheticalSma);
    operand('previousClose', scenario.previousClose);
    operand('previousSma', scenario.previousSma);

    const evaluationId = newId('evl');
    const reasons = scenario.reasons.slice(0, 20);
    const evidence: Evidence = {
      id: newId('evd'),
      snapshotId,
      queryHash,
      status: scenario.nextAboveSma,
      inputBarIds: scenario.inputBarIds,
      operands,
      formulaId: NEXT_CLOSE_FORMULA_ID,
      result: null,
      reasons,
    };
    const stored: StoredNextClose = {
      evaluationId,
      snapshotId,
      dataRevision: frozen.snapshot.dataRevision,
      engineVersion: ENGINE_VERSION,
      queryHash,
      status,
      policy,
      reasons,
      operation: 'next_close',
      scenario: { baseSnapshotId: snapshotId, ...scenario, reasons },
      evidenceIds: [evidence.id],
    };
    this.persist(owner, snapshotId, 'next_close', queryHash, status, operation, stored, [evidence], writer);
    return this.nextCloseResponse(stored, [evidence], requestId);
  }

  /**
   * Storage caps for a new evaluation: per session (evaluations, evidence rows) and the server's database ceiling.
   * Counted through the owner's snapshots so every step uses an index (evaluations and evidence have no owner index).
   */
  private assertCanStore(owner: string): void {
    const maxEvaluations = this.opts.maxEvaluationsPerSession ?? MAX_EVALUATIONS_PER_SESSION;
    const maxEvidence = this.opts.maxEvidencePerSession ?? MAX_EVIDENCE_PER_SESSION;
    const evaluations = this.db
      .prepare('SELECT COUNT(*) AS n FROM snapshots s JOIN evaluations e ON e.primary_snapshot_id = s.id WHERE s.owner_session_id = ?')
      .get(owner) as { n: number };
    if (evaluations.n >= maxEvaluations) {
      throw new ApiError('RATE_LIMITED', `Evaluation limit reached for this session (${maxEvaluations} stored). Earlier results stay readable, and repeating one of them still works.`, { retryable: false });
    }
    const evidence = this.db
      .prepare('SELECT COUNT(*) AS n FROM snapshots s JOIN evaluations e ON e.primary_snapshot_id = s.id JOIN evidence v ON v.evaluation_id = e.id WHERE s.owner_session_id = ?')
      .get(owner) as { n: number };
    if (evidence.n >= maxEvidence) {
      throw new ApiError('RATE_LIMITED', `Evidence limit reached for this session (${maxEvidence} records stored). Earlier results stay readable, and repeating one of them still works.`, { retryable: false });
    }
    this.opts.storage?.assertWritable('evaluations');
  }

  /** Refuses (422) a rule that reads more bars than the per-request budget, naming a scope that would fit. */
  private assertWithinBudget(query: Query, fromIndex: number, toIndex: number): void {
    const budget = this.opts.ruleWorkBudget ?? RULE_WORK_BUDGET;
    const w = ruleWork(query, fromIndex, toIndex);
    if (w.units <= budget) return;
    const field = query.kind === 'sma_cross' ? 'period' : query.kind === 'return' ? 'intervals' : 'lookback';
    const fits = Math.max(1, budget - w.lookback);
    const n = (x: number) => x.toLocaleString('en-US');
    throw new ApiError(
      'UNSUPPORTED_OPERATION',
      `This rule reads about ${n(w.units)} bars (${n(w.endpoints)} in scope plus ${n(w.warmup)} of warm-up); one request may read at most ${n(budget)}. Narrow the scope to about ${n(fits)} bars.`,
      { details: [{ field: 'scope', reason: `${n(w.endpoints)} bars in scope; at most about ${n(fits)} fit with this ${field}.` }] },
    );
  }

  private queryHash(snapshotId: string, operation: Record<string, unknown>): string {
    return sha256Hex(queryHashInput({ engineVersion: ENGINE_VERSION, primarySnapshotId: snapshotId, inputSnapshotIds: [snapshotId], operation }));
  }

  /** Cache lookups are owner-scoped: equal numerical identities never leak another session's evaluation. */
  private cachedId(owner: string, snapshotId: string, queryHash: string): string | undefined {
    const row = this.db
      .prepare('SELECT id FROM evaluations WHERE primary_snapshot_id = ? AND query_hash = ? AND engine_version = ? AND owner_session_id = ?')
      .get(snapshotId, queryHash, ENGINE_VERSION, owner) as { id: string } | undefined;
    return row?.id;
  }

  private loadStored(owner: string, evaluationId: string): Stored {
    const row = this.db.prepare('SELECT response_json FROM evaluations WHERE id = ? AND owner_session_id = ?').get(evaluationId, owner) as { response_json: string } | undefined;
    if (!row) throw notFound('Evaluation');
    return JSON.parse(row.response_json) as Stored;
  }

  /** Writes one new evaluation and its evidence, after charging the writer's per-address budget for the bytes. */
  private persist(owner: string, snapshotId: string, operation: Stored['operation'], queryHash: string, status: CollectionStatus, request: object, stored: Stored, evidence: readonly Evidence[], writer: string): void {
    const now = nowIso();
    const requestJson = JSON.stringify(request);
    const storedJson = JSON.stringify(stored);
    const evidenceJson = evidence.map((e) => JSON.stringify(e));
    const bytes = [requestJson, storedJson, ...evidenceJson].reduce((sum, s) => sum + Buffer.byteLength(s, 'utf8'), 0);
    this.opts.writes?.take('evaluation', writer, bytes);
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO evaluations (id, owner_session_id, primary_snapshot_id, operation, query_hash, engine_version, status, request_json, response_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(stored.evaluationId, owner, snapshotId, operation, queryHash, ENGINE_VERSION, status, requestJson, storedJson, now);
      this.db.prepare('INSERT INTO evaluation_inputs (evaluation_id, snapshot_id, owner_session_id) VALUES (?, ?, ?)').run(stored.evaluationId, snapshotId, owner);
      const ins = this.db.prepare('INSERT INTO evidence (id, owner_session_id, evaluation_id, snapshot_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      evidence.forEach((e, i) => ins.run(e.id, owner, stored.evaluationId, snapshotId, evidenceJson[i]!, now));
    })();
  }

  /** Owned evidence in the order of `ids`. */
  private evidenceByIds(owner: string, ids: readonly string[]): Evidence[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT id, payload_json FROM evidence WHERE owner_session_id = ? AND id IN (${ids.map(() => '?').join(',')})`)
      .all(owner, ...ids) as Array<{ id: string; payload_json: string }>;
    const byId = new Map(rows.map((r) => [r.id, JSON.parse(r.payload_json) as Evidence]));
    return ids.map((id) => byId.get(id)).filter((e): e is Evidence => e !== undefined);
  }

  /** `page` is the evidence for matchIds[offset .. offset+page.length). */
  private queryPage(stored: StoredQuery, page: Evidence[], requestId: string, offset: number): QueryEvaluationResponse {
    const { matchIds, ...rest } = stored;
    const end = offset + page.length;
    return { requestId, ...rest, evidence: page, matches: page.map((e) => e.id), nextCursor: end < matchIds.length ? `o${end}` : null };
  }

  private nextCloseResponse(stored: StoredNextClose, evidence: Evidence[], requestId: string): NextCloseEvaluationResponse {
    const { evidenceIds: _ids, ...rest } = stored;
    return { requestId, ...rest, evidence };
  }
}
