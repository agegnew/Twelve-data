// F09 next-close scenario (DOMAIN_MODEL §7). The hypothetical close is an input to this calculation only; it is
// never written into bars. For N >= 2, S = sum of the N-1 eligible closes ending at the anchor bar and p the
// assumed next close: nextSMA = (S+p)/N, and the next close is strictly above it exactly when p·(N-1) > S.
import type { Bar, CollectionStatus, GapPolicy, Policy, ScenarioResult } from '@trace/contracts';
import { D, parseDecimal, toDecimalString, type Dec } from './decimal.ts';
import { isEligible, REASONS, windowCoverageReason } from './smaCross.ts';

export const NEXT_CLOSE_FORMULA_ID = 'next_close_above_sma_v1';

export interface NextCloseBoundaryInput {
  bars: readonly Bar[];
  /** Index of the last observed bar (the baseline). The hypothetical bar is anchorIndex + 1. */
  anchorIndex: number;
  period: number;
  gapPolicy: GapPolicy;
}

/** Everything about the next completed bar that does not depend on the assumed price. */
export interface NextCloseBoundary {
  status: 'available' | 'insufficient_data' | 'unavailable';
  anchorBarId: string | null;
  period: number;
  previousClose: string | null;
  previousSma: string | null;
  /** S = sum of the N-1 closes ending at the anchor. */
  precedingSum: string | null;
  /** S/(N-1). Next close strictly above the next SMA iff assumed > boundary; equal means "at". */
  boundary: string | null;
  /** Anchor close vs anchor SMA (C[a]·N vs window sum). Decides whether a NEW upward cross is possible. */
  priorPosition: 'above' | 'at' | 'below' | 'insufficient_data' | 'unavailable';
  inputBarIds: string[];
  reasons: string[];
}

const SETTLED: Policy['barPolicy'] = 'ended_provider_reconciled';

/** Checks eligibility, coverage and prices of bars[from..to]; returns parsed closes or a failure. */
function window(
  bars: readonly Bar[],
  from: number,
  to: number,
  gapPolicy: GapPolicy,
): { ok: true; closes: Dec[] } | { ok: false; status: 'insufficient_data' | 'unavailable'; reason: string } {
  const policy: Policy = { barPolicy: SETTLED, gapPolicy };
  for (let i = from; i <= to; i++) {
    if (!isEligible(bars[i]!, policy)) return { ok: false, status: 'insufficient_data', reason: REASONS.INPUT_NOT_RECONCILED };
  }
  if (gapPolicy === 'require_covered_window') {
    const reason = windowCoverageReason(bars, from, to);
    if (reason) return { ok: false, status: 'insufficient_data', reason };
  }
  const closes: Dec[] = [];
  for (let i = from; i <= to; i++) {
    const c = parseDecimal(bars[i]!.close);
    if (c === null) return { ok: false, status: 'unavailable', reason: REASONS.INVALID_PRICE };
    closes.push(c);
  }
  return { ok: true, closes };
}

export function nextCloseBoundary(input: NextCloseBoundaryInput): NextCloseBoundary {
  const { bars, anchorIndex: a, period: N, gapPolicy } = input;
  const anchor = bars[a];
  const result: NextCloseBoundary = {
    status: 'insufficient_data',
    anchorBarId: anchor?.id ?? null,
    period: N,
    previousClose: null,
    previousSma: null,
    precedingSum: null,
    boundary: null,
    priorPosition: 'insufficient_data',
    inputBarIds: [],
    reasons: [],
  };
  if (!anchor || !Number.isInteger(N) || N < 2) {
    result.reasons.push(REASONS.ANCHOR_NOT_IN_SNAPSHOT);
    return result;
  }
  const sStart = a - (N - 2);
  if (sStart < 0) {
    result.reasons.push(REASONS.INSUFFICIENT_WARMUP);
    return result;
  }
  const s = window(bars, sStart, a, gapPolicy);
  if (!s.ok) {
    result.status = s.status;
    result.priorPosition = s.status;
    result.reasons.push(s.reason);
    result.inputBarIds = bars.slice(sStart, a + 1).map((b) => b.id);
    return result;
  }
  let S: Dec = new D(0);
  for (const c of s.closes) S = S.plus(c);
  const anchorClose = s.closes[s.closes.length - 1]!;
  result.status = 'available';
  result.previousClose = anchor.close;
  result.precedingSum = toDecimalString(S);
  result.boundary = toDecimalString(S.div(N - 1));

  // The prior SMA at the anchor needs one more close, C[a-N+1], before the S window.
  const pStart = a - N + 1;
  if (pStart < 0) {
    result.inputBarIds = bars.slice(sStart, a + 1).map((b) => b.id);
    result.reasons.push(REASONS.PRIOR_SMA_UNAVAILABLE);
    return result;
  }
  result.inputBarIds = bars.slice(pStart, a + 1).map((b) => b.id);
  const p = window(bars, pStart, a, gapPolicy);
  if (!p.ok) {
    result.priorPosition = p.status;
    result.reasons.push(REASONS.PRIOR_SMA_UNAVAILABLE, p.reason);
    return result;
  }
  const prevSum = S.plus(p.closes[0]!);
  result.previousSma = toDecimalString(prevSum.div(N));
  const cmp = anchorClose.times(N).comparedTo(prevSum);
  result.priorPosition = cmp > 0 ? 'above' : cmp === 0 ? 'at' : 'below';
  return result;
}

export interface NextCloseScenarioInput extends NextCloseBoundaryInput {
  assumedNextClose: string;
}

/** Full scenario result (ScenarioResult without baseSnapshotId, which the service adds) plus the evaluation status. */
export function nextCloseScenario(input: NextCloseScenarioInput): {
  status: CollectionStatus;
  scenario: Omit<ScenarioResult, 'baseSnapshotId'>;
} {
  const b = nextCloseBoundary(input);
  const p = parseDecimal(input.assumedNextClose);
  const base = {
    anchorBarId: b.anchorBarId ?? '',
    period: input.period,
    assumedNextClose: input.assumedNextClose,
    previousClose: b.previousClose,
    previousSma: b.previousSma,
    precedingSum: b.precedingSum,
    boundary: b.boundary,
    inputBarIds: b.inputBarIds,
    reasons: [...b.reasons],
  };
  if (p === null || !p.greaterThan(0)) {
    return {
      status: 'unavailable',
      scenario: { ...base, hypotheticalSma: null, positionVsSma: 'unavailable', nextAboveSma: 'unavailable', newUpwardCross: 'unavailable', reasons: [...base.reasons, REASONS.INVALID_ASSUMED_PRICE] },
    };
  }
  if (b.status !== 'available' || b.precedingSum === null) {
    const st = b.status === 'unavailable' ? 'unavailable' : 'insufficient_data';
    return { status: st, scenario: { ...base, hypotheticalSma: null, positionVsSma: st, nextAboveSma: st, newUpwardCross: st } };
  }
  const N = input.period;
  const S = new D(b.precedingSum);
  const cmp = p.times(N - 1).comparedTo(S);
  const positionVsSma = cmp > 0 ? 'above' : cmp === 0 ? 'at' : 'below';
  const nextAboveSma = cmp > 0 ? 'match' : 'no_match';
  let newUpwardCross: ScenarioResult['newUpwardCross'];
  if (b.priorPosition === 'insufficient_data' || b.priorPosition === 'unavailable') newUpwardCross = b.priorPosition;
  else if (b.priorPosition === 'above') newUpwardCross = 'no_match';
  else newUpwardCross = cmp > 0 ? 'match' : 'no_match';
  // The scenario answers two questions; when only next-above-SMA is decidable the result is partial, not complete.
  const decided = newUpwardCross === 'match' || newUpwardCross === 'no_match';
  return {
    status: decided ? 'complete' : 'partial',
    scenario: {
      ...base,
      hypotheticalSma: toDecimalString(S.plus(p).div(N)),
      positionVsSma,
      nextAboveSma,
      newUpwardCross,
    },
  };
}
