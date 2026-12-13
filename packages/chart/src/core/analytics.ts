// The analysis the chart computes itself, on the same candles it draws. Pure functions, no DOM, easy to port.
//
//   Indicators   SMA, EMA, Bollinger, RSI (Wilder): one value per candle, null until there is enough history.
//   Echoes       the past windows whose shape best matches the latest candles, and what happened after each.
//   rangeStats   everything a trader asks about a selected stretch of time, including how much data is missing in it.
import type { Bar } from './types.ts';

// ------------------------------------------------------------------------------------------------ indicators

export function sma(values: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period < 1) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period < 1 || values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = 0;
  for (let i = 0; i < period; i++) prev += values[i]!;
  prev /= period; // seeded with the SMA of the first `period` values
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

export function bollinger(values: readonly number[], period: number, k = 2): { mid: (number | null)[]; upper: (number | null)[]; lower: (number | null)[] } {
  const mid = sma(values, period);
  const upper: (number | null)[] = new Array(values.length).fill(null);
  const lower: (number | null)[] = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    const m = mid[i];
    if (m === null || m === undefined) continue;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (values[j]! - m) ** 2;
    const sd = Math.sqrt(v / period); // population SD, as most charting tools use
    upper[i] = m + k * sd;
    lower[i] = m - k * sd;
  }
  return { mid, upper, lower };
}

/** Wilder's RSI. A window with no losses is 100, with no movement at all is 50. */
export function rsi(values: readonly number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  const val = () => (loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  out[period] = val();
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(0, d)) / period;
    loss = (loss * (period - 1) + Math.max(0, -d)) / period;
    out[i] = val();
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ echoes

export interface EchoOptions {
  /** Candles in the shape being matched (the latest ones). */
  window?: number;
  /** Candles followed after each match. */
  horizon?: number;
  /** Matches kept. */
  count?: number;
  /** Lowest correlation accepted (−1…1). */
  minScore?: number;
}

export interface EchoMatch {
  /** Index of the match's last candle. */
  end: number;
  start: number;
  /** Pearson correlation of the z-scored log returns with the latest window (1 = same shape). */
  score: number;
  /** Relative move after the match: path[k] = close[end+k+1] / close[end] − 1. */
  path: number[];
}

export interface EchoResult {
  window: number;
  horizon: number;
  /** Index of the latest candle (the window being matched ends here). */
  end: number;
  matches: EchoMatch[];
  /** Per step k: median, 25th and 75th percentile of the matches' relative moves. */
  median: number[];
  low: number[];
  high: number[];
}

function zscore(xs: number[]): number[] | null {
  const n = xs.length;
  let mean = 0;
  for (const x of xs) mean += x;
  mean /= n;
  let v = 0;
  for (const x of xs) v += (x - mean) ** 2;
  const sd = Math.sqrt(v / n);
  return sd > 0 ? xs.map((x) => (x - mean) / sd) : null;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Finds the past windows most similar in shape to the latest `window` candles. Shape = z-scored log returns, so
 * level and volatility don't matter, only the pattern of moves. Matches never overlap each other or the latest
 * window, and each must have `horizon` candles after it. History, not a forecast: the result says what followed
 * similar shapes before, nothing more.
 */
export function findEchoes(closes: readonly number[], opts: EchoOptions = {}): EchoResult | null {
  const w = Math.max(5, Math.floor(opts.window ?? 30));
  const h = Math.max(1, Math.floor(opts.horizon ?? 20));
  const count = Math.max(1, Math.floor(opts.count ?? 5));
  const minScore = opts.minScore ?? 0.3;
  const n = closes.length;
  if (n < 2 * w + h + 2) return null;
  const r: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    r[i] = a > 0 && b > 0 ? Math.log(b / a) : b - a;
  }
  const end = n - 1;
  const target = zscore(r.slice(end - w + 1, end + 1));
  if (!target) return null;
  const scored: { end: number; score: number }[] = [];
  for (let e = w; e + h <= end - w; e++) {
    const cand = zscore(r.slice(e - w + 1, e + 1));
    if (!cand) continue;
    let s = 0;
    for (let k = 0; k < w; k++) s += target[k]! * cand[k]!;
    scored.push({ end: e, score: s / w });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked: EchoMatch[] = [];
  for (const c of scored) {
    if (c.score < minScore || picked.length >= count) break;
    if (picked.some((p) => Math.abs(p.end - c.end) < w)) continue;
    const base = closes[c.end]!;
    const path: number[] = [];
    for (let k = 1; k <= h; k++) path.push(closes[c.end + k]! / base - 1);
    picked.push({ end: c.end, start: c.end - w + 1, score: c.score, path });
  }
  if (!picked.length) return { window: w, horizon: h, end, matches: [], median: [], low: [], high: [] };
  const median: number[] = [];
  const low: number[] = [];
  const high: number[] = [];
  for (let k = 0; k < h; k++) {
    const col = picked.map((p) => p.path[k]!).sort((a, b) => a - b);
    median.push(quantile(col, 0.5));
    low.push(quantile(col, 0.25));
    high.push(quantile(col, 0.75));
  }
  return { window: w, horizon: h, end, matches: picked, median, low, high };
}

// ------------------------------------------------------------------------------------------------ range stats

export interface RangeStats {
  from: number;
  to: number;
  bars: number;
  open: number;
  close: number;
  change: number;
  changePct: number;
  high: number;
  highTime: number;
  low: number;
  lowTime: number;
  /** Worst peak-to-trough fall inside the range, as a negative percent. */
  maxDrawdownPct: number;
  /** Best trough-to-peak rise inside the range. */
  maxRunupPct: number;
  volume: number | null;
  /** Standard deviation of per-candle returns, percent. */
  volatilityPct: number;
  upBars: number;
  downBars: number;
  /** Intervals with no data inside the range (honesty: stats over holes are weaker). */
  missingIntervals: number;
}

/** Stats for bars[i0..i1] (inclusive). `missing(i)` reports missing intervals before bar i. */
export function rangeStats(bars: readonly Bar[], i0: number, i1: number, missing: (i: number) => number = () => 0): RangeStats | null {
  const a = Math.max(0, Math.min(i0, i1));
  const b = Math.min(bars.length - 1, Math.max(i0, i1));
  if (b < a || !bars[a]) return null;
  const first = bars[a]!;
  const last = bars[b]!;
  let high = -Infinity;
  let low = Infinity;
  let highTime = first.time;
  let lowTime = first.time;
  let vol = 0;
  let hasVol = false;
  let peak = first.open;
  let trough = first.open;
  let dd = 0;
  let ru = 0;
  let up = 0;
  let down = 0;
  let missingIntervals = 0;
  const rets: number[] = [];
  for (let i = a; i <= b; i++) {
    const x = bars[i]!;
    if (x.high > high) {
      high = x.high;
      highTime = x.time;
    }
    if (x.low < low) {
      low = x.low;
      lowTime = x.time;
    }
    if (x.volume !== undefined) {
      vol += x.volume;
      hasVol = true;
    }
    if (x.close > x.open) up++;
    else if (x.close < x.open) down++;
    // Drawdown and run-up compare this candle's low (high) with the best (worst) price seen BEFORE it, plus its open.
    // Inside one candle the order of high and low is unknown, so it never counts its own high→low as a fall.
    peak = Math.max(peak, x.open);
    if (peak > 0) dd = Math.min(dd, (x.low - peak) / peak);
    trough = Math.min(trough, x.open);
    if (trough > 0) ru = Math.max(ru, (x.high - trough) / trough);
    peak = Math.max(peak, x.high);
    trough = Math.min(trough, x.low);
    if (i > a) {
      const p = bars[i - 1]!.close;
      if (p > 0) rets.push(x.close / p - 1);
      missingIntervals += missing(i);
    }
  }
  let vsd = 0;
  if (rets.length > 1) {
    const m = rets.reduce((s, v) => s + v, 0) / rets.length;
    vsd = Math.sqrt(rets.reduce((s, v) => s + (v - m) ** 2, 0) / (rets.length - 1));
  }
  const change = last.close - first.open;
  return {
    from: first.time,
    to: last.time,
    bars: b - a + 1,
    open: first.open,
    close: last.close,
    change,
    changePct: first.open !== 0 ? (change / first.open) * 100 : 0,
    high,
    highTime,
    low,
    lowTime,
    maxDrawdownPct: dd * 100,
    maxRunupPct: ru * 100,
    volume: hasVol ? vol : null,
    volatilityPct: vsd * 100,
    upBars: up,
    downBars: down,
    missingIntervals,
  };
}
