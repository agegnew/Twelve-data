import type {
  Bar,
  CollectionStatus,
  EvaluationSummary,
  EvidenceStatus,
  Operand,
  Policy,
  SmaCrossQuery,
} from '@trace/contracts';
import { D, exactContext, parseDecimal, toDecimalString, type Dec } from './decimal.ts';

// 0.2.0: require_covered_window accepts provider-skipped closures and consecutive session dates (see
// pairCoverageReason); facts gapPct/changePct are rounded once; Bollinger fact ids carry a non-default k.
export const ENGINE_VERSION = 'trace-engine-0.2.0';

export const REASONS = {
  INSUFFICIENT_WARMUP: 'INSUFFICIENT_WARMUP',
  INPUT_NOT_RECONCILED: 'INPUT_NOT_RECONCILED',
  WINDOW_NOT_COVERED: 'WINDOW_NOT_COVERED',
  UNKNOWN_INTERVAL_END: 'UNKNOWN_INTERVAL_END',
  INVALID_PRICE: 'INVALID_PRICE',
  EMPTY_SCOPE: 'EMPTY_SCOPE',
  NO_ELIGIBLE_ENDPOINTS: 'NO_ELIGIBLE_ENDPOINTS',
  SOME_ENDPOINTS_NOT_EVALUATED: 'SOME_ENDPOINTS_NOT_EVALUATED',
  PROVISIONAL_INPUTS_ALLOWED: 'PROVISIONAL_INPUTS_ALLOWED',
  COVERAGE_NOT_ASSERTED: 'COVERAGE_NOT_ASSERTED',
  NONPOSITIVE_BASELINE: 'NONPOSITIVE_BASELINE',
  ANCHOR_NOT_IN_SNAPSHOT: 'ANCHOR_NOT_IN_SNAPSHOT',
  PRIOR_SMA_UNAVAILABLE: 'PRIOR_SMA_UNAVAILABLE',
  INVALID_ASSUMED_PRICE: 'INVALID_ASSUMED_PRICE',
} as const;

export interface EndpointResult {
  endpointIndex: number;
  endpointBarId: string;
  status: EvidenceStatus;
  inputBarIds: string[];
  operands: Operand[];
  formulaId: string;
  reasons: string[];
  /** Optional numerical result (e.g. returnPct for the return family). */
  result?: { value: string; unit: string } | null;
}

export interface CollectionEvaluation {
  status: CollectionStatus;
  endpoints: EndpointResult[];
  summary: EvaluationSummary;
  reasons: string[];
}

/** A bar may feed a calculation under the policy. */
export function isEligible(bar: Bar, policy: Policy): boolean {
  if (policy.barPolicy === 'allow_provisional') return true;
  return bar.quality.phase === 'interval_ended' && bar.quality.reconciliation === 'provider_reconciled';
}

/** Calendar date after a YYYY-MM-DD session date (pure calendar arithmetic; the date is never treated as an instant). */
function followingDate(date: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1)).toISOString().slice(0, 10);
}

/** A bar the provider itself delivered (history or reconciliation), as opposed to one Trace built from stream ticks. */
function providerBar(bar: Bar): boolean {
  return bar.origin !== 'stream_aggregate' && (bar.origin === 'provider_history' || bar.quality.reconciliation === 'provider_reconciled');
}

/**
 * Whether bar and next (adjacent in the frozen array) form a covered pair under require_covered_window.
 * - A null interval end cannot assert coverage: UNKNOWN_INTERVAL_END.
 * - Two provider bars are covered when next starts at or after bar's known end. The provider's own sequence declares
 *   coverage, so a market closure it skipped (overnight, weekend, holiday) is not a hole. Overlap is not covered.
 * - If either bar is a stream_aggregate (built by Trace from ticks), the strict rule applies: next must start exactly
 *   where bar ends, because a server outage would otherwise hide missing intervals.
 * - Session dates: consecutive provider session_date bars (strictly increasing dates) are covered; with a
 *   stream_aggregate on either side the next session must be the following calendar date (the strict rule for
 *   sessions). Mixing a session date with an instant is never covered.
 */
function pairCoverageReason(bar: Bar, next: Bar): string | null {
  if (bar.endAt === null) return REASONS.UNKNOWN_INTERVAL_END;
  const strict = !(providerBar(bar) && providerBar(next));
  if (bar.time.kind === 'session_date' || next.time.kind === 'session_date') {
    if (bar.time.kind !== 'session_date' || next.time.kind !== 'session_date') return REASONS.WINDOW_NOT_COVERED;
    const covered = strict ? next.time.date === followingDate(bar.time.date) : next.time.date > bar.time.date;
    return covered ? null : REASONS.WINDOW_NOT_COVERED;
  }
  const end = Date.parse(bar.endAt);
  const nextStart = Date.parse(next.time.timestamp);
  // NaN on either side compares false, so an unparseable time is never covered.
  const covered = strict ? end === nextStart : nextStart >= end;
  return covered ? null : REASONS.WINDOW_NOT_COVERED;
}

/**
 * require_covered_window: no bar in bars[from..to] may report an observation gap, and every adjacent pair must be
 * covered (see pairCoverageReason). The first failure in index order decides the reason. O(to − from).
 */
export function windowCoverageReason(bars: readonly Bar[], from: number, to: number): string | null {
  for (let i = from; i <= to; i++) {
    const bar = bars[i]!;
    if (bar.quality.observedCoverage === 'gap') return REASONS.WINDOW_NOT_COVERED;
    if (i < to) {
      const reason = pairCoverageReason(bar, bars[i + 1]!);
      if (reason) return reason;
    }
  }
  return null;
}

/** Answers windowCoverageReason(bars, from, to) in O(1) for any window inside [lo, hi], after O(hi − lo) setup. */
export interface CoverageIndex {
  reason(from: number, to: number): string | null;
}

export function coverageIndex(bars: readonly Bar[], lo = 0, hi = bars.length - 1): CoverageIndex {
  const size = Math.max(0, hi - lo + 1);
  // nextGap[k] / nextPair[k]: first offset >= k with an observation gap / an uncovered pair (k, k+1); size if none.
  const nextGap = new Int32Array(size + 1);
  const nextPair = new Int32Array(size + 1);
  const pairCode: Array<string | null> = new Array(size).fill(null);
  nextGap[size] = size;
  nextPair[size] = size;
  for (let k = size - 1; k >= 0; k--) {
    const bar = bars[lo + k]!;
    nextGap[k] = bar.quality.observedCoverage === 'gap' ? k : nextGap[k + 1]!;
    const code = k + 1 < size ? pairCoverageReason(bar, bars[lo + k + 1]!) : null;
    pairCode[k] = code;
    nextPair[k] = code ? k : nextPair[k + 1]!;
  }
  return {
    reason(from: number, to: number): string | null {
      if (from > to) return null;
      if (from < lo || to > hi) return windowCoverageReason(bars, from, to);
      const g = nextGap[from - lo]!;
      const p = nextPair[from - lo]!;
      const gapHit = g <= to - lo;
      const pairHit = p < to - lo;
      if (!gapHit && !pairHit) return null;
      // Same order as the loop: at one index the bar's own gap is checked before its pair.
      if (gapHit && (!pairHit || g <= p)) return REASONS.WINDOW_NOT_COVERED;
      return pairCode[p]!;
    },
  };
}

/** count(from, to) = number of indices i in [from, to] (inside [lo, hi]) with pred(i). O(1) per query. */
export function rangeCounter(lo: number, hi: number, pred: (i: number) => boolean): (from: number, to: number) => number {
  const size = Math.max(0, hi - lo + 1);
  const prefix = new Int32Array(size + 1);
  for (let k = 0; k < size; k++) prefix[k + 1] = prefix[k]! + (pred(lo + k) ? 1 : 0);
  return (from, to) => (from > to ? 0 : prefix[to - lo + 1]! - prefix[from - lo]!);
}

/** Collection status and reasons from a summary; shared by every rule family. */
export function collectionVerdict(summary: EvaluationSummary, policy: Policy): { status: CollectionStatus; reasons: string[] } {
  const reasons: string[] = [];
  let status: CollectionStatus;
  if (summary.endpoints === 0) {
    status = 'insufficient_data';
    reasons.push(REASONS.EMPTY_SCOPE);
  } else if (summary.evaluated === 0) {
    status = summary.unavailable === summary.endpoints ? 'unavailable' : 'insufficient_data';
    reasons.push(REASONS.NO_ELIGIBLE_ENDPOINTS);
  } else if (summary.evaluated < summary.endpoints) {
    status = 'partial';
    reasons.push(REASONS.SOME_ENDPOINTS_NOT_EVALUATED);
  } else {
    status = 'complete';
  }
  if (policy.barPolicy === 'allow_provisional') reasons.push(REASONS.PROVISIONAL_INPUTS_ALLOWED);
  if (policy.gapPolicy === 'available_bars') reasons.push(REASONS.COVERAGE_NOT_ASSERTED);
  return { status, reasons };
}

/**
 * Simple moving average of closes, for display. Values are decimal strings or null during warm-up or when an
 * input is not a valid price. SMA[t] = sum(C[t-N+1..t]) / N. O(n): an exact rolling sum.
 */
export function smaSeries(closes: readonly string[], period: number): Array<string | null> {
  const out: Array<string | null> = new Array(closes.length).fill(null);
  if (!Number.isInteger(period) || period < 1) return out;
  const parsed = closes.map((c) => parseDecimal(c));
  const X = exactContext(parsed, period + 1);
  let sum: Dec = new X(0);
  let invalidInWindow = 0;
  for (let i = 0; i < parsed.length; i++) {
    const v = parsed[i];
    if (v === null || v === undefined) invalidInWindow++;
    else sum = sum.plus(v);
    if (i >= period) {
      const old = parsed[i - period];
      if (old === null || old === undefined) invalidInWindow--;
      else sum = sum.minus(old);
    }
    if (i >= period - 1 && invalidInWindow === 0) out[i] = toDecimalString(new D(sum).div(period));
  }
  return out;
}

function assertPeriod(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer, got ${value}`);
}

type CrossDirection = 'up' | 'down';

interface SmaCrossInput {
  bars: readonly Bar[];
  query: SmaCrossQuery;
  scope: { fromIndex: number; toIndex: number };
  policy: Policy;
  unit: string;
}

/**
 * Evaluates an SMA crossing at every endpoint in [fromIndex, toIndex] of the frozen bar array.
 * Up:   C[t-1] <= SMA[t-1] and C[t] > SMA[t].   Down: C[t-1] >= SMA[t-1] and C[t] < SMA[t].
 * Predicates compare C×N against the exact window sum, so rounding of the displayed average never decides truth.
 * Endpoint t needs closes t-N..t (N+1 bars), which may precede the scope as warm-up.
 * O(n): window sums roll exactly (see exactContext); eligibility, coverage and price validity are O(1) range lookups.
 */
export function evaluateSmaCross(input: SmaCrossInput): CollectionEvaluation {
  return smaCrossPass(input.bars, input.query.period, input.scope, input.policy, input.unit, [input.query.direction])[0]!;
}

/** Upward and downward crossings in one pass over the same endpoints; each equals evaluateSmaCross for its direction. */
export function evaluateSmaCrossBoth(input: Omit<SmaCrossInput, 'query'> & { period: number }): { up: CollectionEvaluation; down: CollectionEvaluation } {
  const [up, down] = smaCrossPass(input.bars, input.period, input.scope, input.policy, input.unit, ['up', 'down']);
  return { up: up!, down: down! };
}

function smaCrossPass(
  bars: readonly Bar[],
  N: number,
  scope: { fromIndex: number; toIndex: number },
  policy: Policy,
  unit: string,
  directions: readonly CrossDirection[],
): CollectionEvaluation[] {
  assertPeriod('SMA period', N);
  const outs = directions.map((direction) => ({
    direction,
    formulaId: direction === 'up' ? 'sma_cross_up_v1' : 'sma_cross_down_v1',
    endpoints: [] as EndpointResult[],
    summary: { endpoints: 0, evaluated: 0, matches: 0, noMatch: 0, insufficient: 0, unavailable: 0 } as EvaluationSummary,
  }));
  const from = Math.max(0, scope.fromIndex);
  const to = Math.min(bars.length - 1, scope.toIndex);
  const notEvaluated = (t: number, status: 'insufficient_data' | 'unavailable', inputBarIds: string[], reason: string) => {
    for (const o of outs) {
      o.summary.endpoints++;
      if (status === 'insufficient_data') o.summary.insufficient++;
      else o.summary.unavailable++;
      o.endpoints.push({ endpointIndex: t, endpointBarId: bars[t]!.id, formulaId: o.formulaId, status, inputBarIds, operands: [], reasons: [reason] });
    }
  };

  if (from <= to) {
    // Every index any endpoint can read: warm-up starts N bars before the first endpoint.
    const lo = Math.max(0, from - N);
    const closes: Array<Dec | null> = new Array(bars.length).fill(null);
    for (let i = lo; i <= to; i++) closes[i] = parseDecimal(bars[i]!.close);
    const ids = bars.map((b) => b.id);
    const ineligible = rangeCounter(lo, to, (i) => !isEligible(bars[i]!, policy));
    const invalid = rangeCounter(lo, to, (i) => closes[i] === null);
    const coverage = policy.gapPolicy === 'require_covered_window' ? coverageIndex(bars, lo, to) : null;
    const X = exactContext(closes.slice(lo, to + 1), N + 1);

    // sum = valid closes in [t-N+1, t] (the window ending at t), rolled forward one bar at a time.
    let sum: Dec = new X(0);
    // The displayed SMA of the window ending at t-1 is the previous SMA at t: computed once, reused.
    let cachedSmaAt = -1;
    let cachedSma = '';
    const smaText = (windowSum: Dec, endIndex: number): string => {
      if (cachedSmaAt === endIndex) return cachedSma;
      cachedSmaAt = endIndex;
      cachedSma = toDecimalString(new D(windowSum).div(N));
      return cachedSma;
    };
    for (let t = lo; t <= to; t++) {
      const prevSum = sum; // valid closes in [t-N, t-1]
      const add = closes[t];
      if (add) sum = sum.plus(add);
      const drop = t - N >= 0 ? closes[t - N] : null;
      if (drop) sum = sum.minus(drop);
      if (t < from) continue;

      const start = t - N;
      if (start < 0) {
        notEvaluated(t, 'insufficient_data', [], REASONS.INSUFFICIENT_WARMUP);
        continue;
      }
      const inputBarIds = ids.slice(start, t + 1);
      if (ineligible(start, t) > 0) {
        notEvaluated(t, 'insufficient_data', inputBarIds, REASONS.INPUT_NOT_RECONCILED);
        continue;
      }
      const reason = coverage ? coverage.reason(start, t) : null;
      if (reason) {
        notEvaluated(t, 'insufficient_data', inputBarIds, reason);
        continue;
      }
      if (invalid(start, t) > 0) {
        notEvaluated(t, 'unavailable', inputBarIds, REASONS.INVALID_PRICE);
        continue;
      }
      // Every close in [t-N, t] is valid here, so prevSum = C[t-N..t-1] and sum = C[t-N+1..t] exactly.
      const curSum = sum;
      const prevScaled = new X(closes[t - 1]!).times(N);
      const curScaled = new X(closes[t]!).times(N);
      const previousSma = smaText(prevSum, t - 1);
      const currentSma = smaText(curSum, t);
      for (const o of outs) {
        const matched =
          o.direction === 'up'
            ? prevScaled.lessThanOrEqualTo(prevSum) && curScaled.greaterThan(curSum)
            : prevScaled.greaterThanOrEqualTo(prevSum) && curScaled.lessThan(curSum);
        const operands: Operand[] = [
          { name: 'previousClose', value: bars[t - 1]!.close, unit },
          { name: 'previousSma', value: previousSma, unit },
          { name: 'currentClose', value: bars[t]!.close, unit },
          { name: 'currentSma', value: currentSma, unit },
        ];
        o.summary.endpoints++;
        o.summary.evaluated++;
        if (matched) o.summary.matches++;
        else o.summary.noMatch++;
        o.endpoints.push({ endpointIndex: t, endpointBarId: bars[t]!.id, formulaId: o.formulaId, status: matched ? 'match' : 'no_match', inputBarIds, operands, reasons: [] });
      }
    }
  }

  return outs.map((o) => {
    const { status, reasons } = collectionVerdict(o.summary, policy);
    return { status, endpoints: o.endpoints, summary: o.summary, reasons };
  });
}
