// Exact-decimal indicator series for display, agents and evidence.
// Every function returns one entry per input close; null during warm-up or when an input in the window is not a
// valid price. An invalid price restarts recursive indicators (EMA, RSI) instead of carrying a guess through it.
import { D, exactContext, parseDecimal, sqrtDecimal, toDecimalString, type Dec } from './decimal.ts';

/** EMA seeded with the SMA of the first N valid closes; alpha = 2/(N+1). */
export function emaSeries(closes: readonly string[], period: number): Array<string | null> {
  const out: Array<string | null> = new Array(closes.length).fill(null);
  if (!Number.isInteger(period) || period < 1) return out;
  const alpha = new D(2).div(period + 1);
  let ema: Dec | null = null;
  let seed: Dec = new D(0);
  let seeded = 0;
  for (let i = 0; i < closes.length; i++) {
    const c = parseDecimal(closes[i]);
    if (c === null) {
      ema = null;
      seed = new D(0);
      seeded = 0;
      continue;
    }
    if (ema === null) {
      seed = seed.plus(c);
      seeded++;
      if (seeded === period) {
        ema = seed.div(period);
        out[i] = toDecimalString(ema);
      }
      continue;
    }
    ema = c.minus(ema).times(alpha).plus(ema);
    out[i] = toDecimalString(ema);
  }
  return out;
}

/** Wilder RSI. RSI = 100 * avgGain / (avgGain + avgLoss); both zero => null (unavailable, never 50 or NaN). */
export function rsiSeries(closes: readonly string[], period: number): Array<string | null> {
  const out: Array<string | null> = new Array(closes.length).fill(null);
  if (!Number.isInteger(period) || period < 1) return out;
  let prev: Dec | null = null;
  let avgGain: Dec | null = null;
  let avgLoss: Dec | null = null;
  let sumGain: Dec = new D(0);
  let sumLoss: Dec = new D(0);
  let changes = 0;
  const zero = new D(0);
  const rsi = (g: Dec, l: Dec): string | null => {
    const den = g.plus(l);
    return den.isZero() ? null : toDecimalString(g.times(100).div(den));
  };
  for (let i = 0; i < closes.length; i++) {
    const c = parseDecimal(closes[i]);
    if (c === null) {
      prev = null;
      avgGain = avgLoss = null;
      sumGain = sumLoss = zero;
      changes = 0;
      continue;
    }
    if (prev === null) {
      prev = c;
      continue;
    }
    const delta = c.minus(prev);
    prev = c;
    const gain = delta.greaterThan(0) ? delta : zero;
    const loss = delta.lessThan(0) ? delta.negated() : zero;
    if (avgGain === null || avgLoss === null) {
      sumGain = sumGain.plus(gain);
      sumLoss = sumLoss.plus(loss);
      changes++;
      if (changes === period) {
        avgGain = sumGain.div(period);
        avgLoss = sumLoss.div(period);
        out[i] = rsi(avgGain, avgLoss);
      }
      continue;
    }
    avgGain = avgGain.times(period - 1).plus(gain).div(period);
    avgLoss = avgLoss.times(period - 1).plus(loss).div(period);
    out[i] = rsi(avgGain, avgLoss);
  }
  return out;
}

export interface BollingerPoint {
  mid: string;
  upper: string;
  lower: string;
}

/**
 * Bollinger bands: SMA(N) ± k × population standard deviation of the same N closes.
 * O(n): an exact rolling Σx and Σx² (see exactContext), then per bar
 *   mid = Σx / N,   variance = (N·Σx² − (Σx)²) / N²,   σ = √variance.
 * The numerator is exact (never negative), so the only roundings are the division and the square root, which is
 * never less exact than averaging rounded squared deviations.
 */
export function bollingerSeries(closes: readonly string[], period: number, k: string): Array<BollingerPoint | null> {
  const out: Array<BollingerPoint | null> = new Array(closes.length).fill(null);
  const mult = parseDecimal(k);
  if (!Number.isInteger(period) || period < 1 || mult === null || mult.isNegative()) return out;
  const parsed = closes.map((c) => parseDecimal(c));
  const X = exactContext(parsed, period + 1, 2);
  const nSquared = new D(period).times(period);
  let sum: Dec = new X(0);
  let sumSq: Dec = new X(0);
  let invalidInWindow = 0;
  for (let i = 0; i < parsed.length; i++) {
    const v = parsed[i];
    if (v === null || v === undefined) invalidInWindow++;
    else {
      const x = new X(v);
      sum = sum.plus(x);
      sumSq = sumSq.plus(x.times(x));
    }
    if (i >= period) {
      const old = parsed[i - period];
      if (old === null || old === undefined) invalidInWindow--;
      else {
        const x = new X(old);
        sum = sum.minus(x);
        sumSq = sumSq.minus(x.times(x));
      }
    }
    if (i < period - 1 || invalidInWindow > 0) continue;
    const mid = new D(sum).div(period);
    const numerator = sumSq.times(period).minus(sum.times(sum));
    const sd = sqrtDecimal(new D(numerator).div(nSquared));
    const band = sd.times(mult);
    out[i] = {
      mid: toDecimalString(mid),
      upper: toDecimalString(mid.plus(band)),
      lower: toDecimalString(mid.minus(band)),
    };
  }
  return out;
}
