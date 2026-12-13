// Rule families beyond sma_cross (return, prior_high_break) and the evaluateQuery dispatcher (DOMAIN_MODEL §4-5).
import type { Bar, EvaluationSummary, Operand, Policy, Query } from '@trace/contracts';
import { D, exactContext, parseDecimal, toDecimalString, type Dec } from './decimal.ts';
import {
  collectionVerdict,
  coverageIndex,
  evaluateSmaCross,
  isEligible,
  rangeCounter,
  REASONS,
  type CollectionEvaluation,
  type EndpointResult,
} from './smaCross.ts';

export interface QueryInput {
  bars: readonly Bar[];
  query: Query;
  scope: { fromIndex: number; toIndex: number };
  policy: Policy;
  unit: string;
}

type Computed =
  | { status: 'match' | 'no_match'; operands: Operand[]; result: { value: string; unit: string } | null }
  | { status: 'unavailable'; reason: string };

/**
 * Shared endpoint loop: warm-up, eligibility and coverage over [t-lookback, t], then the family's exact predicate.
 * Status aggregation is identical to evaluateSmaCross. Eligibility and coverage are O(1) range lookups, so the loop
 * is O(n) plus whatever `compute` costs (O(1) for every family here).
 */
function runEndpoints(
  input: Omit<QueryInput, 'query'>,
  lookback: number,
  formulaId: string,
  compute: (t: number) => Computed,
): CollectionEvaluation {
  const { bars, policy } = input;
  if (!Number.isInteger(lookback) || lookback < 1) throw new RangeError(`lookback must be a positive integer, got ${lookback}`);
  const from = Math.max(0, input.scope.fromIndex);
  const to = Math.min(bars.length - 1, input.scope.toIndex);
  const endpoints: EndpointResult[] = [];
  const summary: EvaluationSummary = { endpoints: 0, evaluated: 0, matches: 0, noMatch: 0, insufficient: 0, unavailable: 0 };
  if (from <= to) {
    const lo = Math.max(0, from - lookback);
    const ids = bars.map((b) => b.id);
    const ineligible = rangeCounter(lo, to, (i) => !isEligible(bars[i]!, policy));
    const coverage = policy.gapPolicy === 'require_covered_window' ? coverageIndex(bars, lo, to) : null;
    for (let t = from; t <= to; t++) {
      summary.endpoints++;
      const base = { endpointIndex: t, endpointBarId: bars[t]!.id, formulaId };
      const start = t - lookback;
      if (start < 0) {
        summary.insufficient++;
        endpoints.push({ ...base, status: 'insufficient_data', inputBarIds: [], operands: [], reasons: [REASONS.INSUFFICIENT_WARMUP] });
        continue;
      }
      const inputBarIds = ids.slice(start, t + 1);
      if (ineligible(start, t) > 0) {
        summary.insufficient++;
        endpoints.push({ ...base, status: 'insufficient_data', inputBarIds, operands: [], reasons: [REASONS.INPUT_NOT_RECONCILED] });
        continue;
      }
      if (coverage) {
        const reason = coverage.reason(start, t);
        if (reason) {
          summary.insufficient++;
          endpoints.push({ ...base, status: 'insufficient_data', inputBarIds, operands: [], reasons: [reason] });
          continue;
        }
      }
      const r = compute(t);
      if (r.status === 'unavailable') {
        summary.unavailable++;
        endpoints.push({ ...base, status: 'unavailable', inputBarIds, operands: [], reasons: [r.reason] });
        continue;
      }
      summary.evaluated++;
      if (r.status === 'match') summary.matches++;
      else summary.noMatch++;
      endpoints.push({ ...base, status: r.status, inputBarIds, operands: r.operands, reasons: [], ...(r.result ? { result: r.result } : {}) });
    }
  }
  const { status, reasons } = collectionVerdict(summary, policy);
  return { status, endpoints, summary, reasons };
}

/**
 * Return over k close-to-close intervals (k+1 closes): R = 100 × (C[t]/C[t-k] − 1), computed as 100·(C[t]−B)/B.
 * Up: R > threshold; down: R < −threshold, decided without division: 100·(C[t]−B) vs ±threshold·B (B > 0).
 * Equality is no_match. A nonpositive baseline is unavailable, never Infinity/NaN.
 */
export function evaluateReturn(input: Omit<QueryInput, 'query'> & { query: Extract<Query, { kind: 'return' }> }): CollectionEvaluation {
  const { bars, query, unit } = input;
  const k = query.intervals;
  const threshold = parseDecimal(query.thresholdPct);
  const formulaId = query.direction === 'up' ? 'return_up_v1' : 'return_down_v1';
  // Closes every endpoint can read, parsed once; one exact context for all of them (power 2 covers a product of two
  // inputs), so precision never decides the predicate.
  const lo = Math.max(0, input.scope.fromIndex - k);
  const hi = Math.min(bars.length - 1, input.scope.toIndex);
  const closes: Array<Dec | null> = new Array(bars.length).fill(null);
  for (let i = lo; i <= hi; i++) closes[i] = parseDecimal(bars[i]!.close);
  const X = exactContext([threshold, ...closes.slice(lo, hi + 1)], 2, 2);
  return runEndpoints(input, k, formulaId, (t) => {
    const B = closes[t - k] ?? null;
    const C = closes[t] ?? null;
    if (B === null || C === null || threshold === null || threshold.isNegative()) return { status: 'unavailable', reason: REASONS.INVALID_PRICE };
    if (!B.greaterThan(0)) return { status: 'unavailable', reason: REASONS.NONPOSITIVE_BASELINE };
    const lhs = new X(C).minus(B).times(100);
    const rhs = new X(threshold).times(B);
    const matched = query.direction === 'up' ? lhs.greaterThan(rhs) : lhs.lessThan(rhs.negated());
    // 100·(C−B)/B rounds once. The algebraically equal 100·(C/B − 1) cancels leading digits for small returns and
    // would report fewer than 40 significant digits.
    const R = new D(lhs).div(B);
    return {
      status: matched ? 'match' : 'no_match',
      operands: [
        { name: 'baselineClose', value: bars[t - k]!.close, unit },
        { name: 'currentClose', value: bars[t]!.close, unit },
        { name: 'returnPct', value: toDecimalString(R), unit: '%' },
        { name: 'thresholdPct', value: query.thresholdPct, unit: '%' },
      ],
      result: { value: toDecimalString(R), unit: '%' },
    };
  });
}

/**
 * Prior-high break: C[t] > max(H[t-N..t-1]). The current bar's high is excluded. Needs N preceding bars.
 * The window maximum comes from one monotonic-deque pass (O(n)); among equal highs the earliest bar is reported,
 * as a left-to-right scan with a strict comparison would.
 */
export function evaluatePriorHigh(input: Omit<QueryInput, 'query'> & { query: Extract<Query, { kind: 'prior_high_break' }> }): CollectionEvaluation {
  const { bars, query, unit } = input;
  const N = query.lookback;
  if (!Number.isInteger(N) || N < 1) throw new RangeError(`lookback must be a positive integer, got ${N}`);
  const from = Math.max(0, input.scope.fromIndex);
  const to = Math.min(bars.length - 1, input.scope.toIndex);
  const lo = Math.max(0, from - N);
  // priorMax[t - lo] = index of the highest high in [t-N, t-1], or -1 if that window holds an unparseable high.
  const priorMax = new Int32Array(Math.max(0, to - lo + 1)).fill(-1);
  if (from <= to) {
    const highs: Array<Dec | null> = new Array(bars.length).fill(null);
    for (let i = lo; i <= to; i++) highs[i] = parseDecimal(bars[i]!.high);
    const invalidHigh = rangeCounter(lo, to, (i) => highs[i] === null);
    const deque = new Int32Array(Math.max(1, to - lo + 1));
    let head = 0;
    let tail = 0; // deque[head..tail) holds indices with non-increasing highs
    for (let t = lo; t <= to; t++) {
      // Window for endpoint t is [t-N, t-1]: bars before t, dropping any older than t-N.
      while (head < tail && deque[head]! < t - N) head++;
      if (t - N >= lo && invalidHigh(t - N, t - 1) === 0 && head < tail) priorMax[t - lo] = deque[head]!;
      // Then bar t joins for later endpoints. Strictly lower highs can never be a later maximum.
      const h = highs[t];
      if (h) {
        while (head < tail && highs[deque[tail - 1]!]!.lessThan(h)) tail--;
        deque[tail++] = t;
      }
    }
  }
  return runEndpoints(input, N, 'prior_high_break_v1', (t) => {
    const C = parseDecimal(bars[t]!.close);
    if (C === null) return { status: 'unavailable', reason: REASONS.INVALID_PRICE };
    const maxIdx = priorMax[t - lo]!;
    if (maxIdx < 0) return { status: 'unavailable', reason: REASONS.INVALID_PRICE };
    const max = parseDecimal(bars[maxIdx]!.high)!;
    const matched = C.greaterThan(max);
    return {
      status: matched ? 'match' : 'no_match',
      operands: [
        { name: 'priorHigh', value: bars[maxIdx]!.high, unit },
        { name: 'currentClose', value: bars[t]!.close, unit },
      ],
      result: null,
    };
  });
}

/** Evaluates any supported rule family with the same result shape as evaluateSmaCross. */
export function evaluateQuery(input: QueryInput): CollectionEvaluation {
  const q = input.query;
  switch (q.kind) {
    case 'sma_cross':
      return evaluateSmaCross({ ...input, query: q });
    case 'return':
      return evaluateReturn({ ...input, query: q });
    case 'prior_high_break':
      return evaluatePriorHigh({ ...input, query: q });
  }
}

