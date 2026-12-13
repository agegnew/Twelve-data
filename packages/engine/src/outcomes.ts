// "What happened next": observed forward returns after given endpoints, from frozen bars only. Never a prediction.
import type { Bar, Policy } from '@trace/contracts';
import { D, parseDecimal, toDecimalString, type Dec } from './decimal.ts';
import { coverageIndex, isEligible, rangeCounter } from './smaCross.ts';

export interface ForwardReturn {
  bars: number;
  status: 'observed' | 'insufficient_data' | 'unavailable';
  toBarId: string | null;
  /** (C[t+h] - C[t]) / C[t] × 100 as an exact decimal string; null unless observed. Zero base => unavailable. */
  returnPct: string | null;
}
export interface HorizonSummary {
  bars: number;
  matches: number;
  observed: number;
  higher: number;
  lower: number;
  unchanged: number;
  insufficient: number;
  unavailable: number;
  medianReturnPct: string | null;
  meanReturnPct: string | null;
}

/**
 * For each endpoint index and each horizon h: observed only when bar t+h exists in the frozen array and every bar
 * t+1..t+h is eligible under the policy; otherwise insufficient_data. Under require_covered_window the bars t..t+h
 * must also be contiguous, so "h bars later" never silently spans a missing interval. A nonpositive or invalid
 * base => unavailable. Eligibility and coverage are O(1) range lookups: O(n + endpoints × horizons) overall.
 */
export function forwardOutcomes(
  bars: readonly Bar[],
  endpointIndices: readonly number[],
  horizons: readonly number[],
  policy: Policy,
): { perEndpoint: ForwardReturn[][]; summary: HorizonSummary[] } {
  const last = bars.length - 1;
  const ineligible = rangeCounter(0, last, (i) => !isEligible(bars[i]!, policy));
  const coverage = policy.gapPolicy === 'require_covered_window' ? coverageIndex(bars) : null;
  const perEndpoint = endpointIndices.map((t) =>
    horizons.map((h): ForwardReturn => {
      const j = t + h;
      if (!Number.isInteger(h) || !Number.isInteger(t) || h < 1 || t < 0 || t >= bars.length || j >= bars.length) return { bars: h, status: 'insufficient_data', toBarId: null, returnPct: null };
      if (ineligible(t + 1, j) > 0) return { bars: h, status: 'insufficient_data', toBarId: bars[j]!.id, returnPct: null };
      if (coverage && coverage.reason(t, j) !== null) return { bars: h, status: 'insufficient_data', toBarId: bars[j]!.id, returnPct: null };
      const base = parseDecimal(bars[t]!.close);
      const end = parseDecimal(bars[j]!.close);
      if (base === null || end === null || !base.greaterThan(0)) return { bars: h, status: 'unavailable', toBarId: bars[j]!.id, returnPct: null };
      return { bars: h, status: 'observed', toBarId: bars[j]!.id, returnPct: toDecimalString(end.minus(base).div(base).times(100)) };
    }),
  );
  const summary = horizons.map((h, hi): HorizonSummary => {
    const values: Dec[] = [];
    const s: HorizonSummary = { bars: h, matches: endpointIndices.length, observed: 0, higher: 0, lower: 0, unchanged: 0, insufficient: 0, unavailable: 0, medianReturnPct: null, meanReturnPct: null };
    for (const row of perEndpoint) {
      const r = row[hi]!;
      if (r.status === 'insufficient_data') s.insufficient++;
      else if (r.status === 'unavailable') s.unavailable++;
      else {
        const v = new D(r.returnPct!);
        values.push(v);
        s.observed++;
        if (v.greaterThan(0)) s.higher++;
        else if (v.lessThan(0)) s.lower++;
        else s.unchanged++;
      }
    }
    if (values.length) {
      const sorted = [...values].sort((a, b) => a.comparedTo(b));
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 ? sorted[mid]! : sorted[mid - 1]!.plus(sorted[mid]!).div(2);
      let sum: Dec = new D(0);
      for (const v of values) sum = sum.plus(v);
      s.medianReturnPct = toDecimalString(median);
      s.meanReturnPct = toDecimalString(sum.div(values.length));
    }
    return s;
  });
  return { perEndpoint, summary };
}
