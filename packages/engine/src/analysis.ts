// Descriptive analysis shared by the browser, the copilot and agents: what a span of candles did, how price sits
// against a level, and "echoes" (the past windows whose shape is closest to the latest one, with what followed).
// Prices and returns are exact decimals. The echo similarity is a float64 ranking score (shape only), never a
// predicate; every number reported about an echo (its return, its path) is computed in decimals from the closes.
import type { Bar } from '@trace/contracts';
import { D, parseDecimal, type Dec } from './decimal.ts';

const HUNDRED = new D(100);

function dec(v: string, what: string): Dec {
  const d = parseDecimal(v);
  if (!d) throw new Error(`analysis: ${what} is not a decimal (${v})`);
  return d;
}

/** Percentage change from a to b, exact; null when a is zero (never Infinity). */
export function pctChange(a: Dec, b: Dec): Dec | null {
  return a.isZero() ? null : b.minus(a).div(a).times(HUNDRED);
}

export interface RangeSummary {
  count: number;
  fromBarId: string;
  toBarId: string;
  open: string;
  close: string;
  /** close vs open of the span, in percent (exact decimal string); null when open is zero. */
  changePct: string | null;
  direction: 'up' | 'down' | 'flat';
  high: string;
  highBarId: string;
  low: string;
  lowBarId: string;
  /** The latest close against the span: above its high, inside, or below its low. */
  latestVsSpan: 'above' | 'inside' | 'below';
  /** Latest close vs the span's close, in percent; null when the span ends at the latest candle. */
  sincePct: string | null;
  latestClose: string;
}

/** What the candles from..to (inclusive indexes, clamped) did, and where the latest candle sits against them. */
export function summarizeRange(bars: readonly Bar[], from: number, to: number): RangeSummary | null {
  const n = bars.length;
  if (!n) return null;
  const a = Math.max(0, Math.min(from, to));
  const b = Math.min(n - 1, Math.max(from, to));
  if (a > b) return null;
  let hi = a;
  let lo = a;
  let hiV = dec(bars[a]!.high, 'high');
  let loV = dec(bars[a]!.low, 'low');
  for (let i = a + 1; i <= b; i++) {
    const h = dec(bars[i]!.high, 'high');
    const l = dec(bars[i]!.low, 'low');
    if (h.gt(hiV)) {
      hiV = h;
      hi = i;
    }
    if (l.lt(loV)) {
      loV = l;
      lo = i;
    }
  }
  const open = dec(bars[a]!.open, 'open');
  const close = dec(bars[b]!.close, 'close');
  const latest = dec(bars[n - 1]!.close, 'close');
  const change = pctChange(open, close);
  return {
    count: b - a + 1,
    fromBarId: bars[a]!.id,
    toBarId: bars[b]!.id,
    open: open.toString(),
    close: close.toString(),
    changePct: change ? change.toString() : null,
    direction: close.gt(open) ? 'up' : close.lt(open) ? 'down' : 'flat',
    high: hiV.toString(),
    highBarId: bars[hi]!.id,
    low: loV.toString(),
    lowBarId: bars[lo]!.id,
    latestVsSpan: latest.gt(hiV) ? 'above' : latest.lt(loV) ? 'below' : 'inside',
    sincePct: b === n - 1 ? null : (pctChange(close, latest)?.toString() ?? null),
    latestClose: latest.toString(),
  };
}

export interface LevelStats {
  price: string;
  /** Candles in from..to whose low..high range contains the level. */
  touches: number;
  lastTouchBarId: string | null;
  latestSide: 'above' | 'at' | 'below';
  /** Latest close vs the level, in percent; null for a zero level. */
  distancePct: string | null;
}

export function levelStats(bars: readonly Bar[], price: string, from: number, to: number): LevelStats | null {
  const n = bars.length;
  const p = parseDecimal(price);
  if (!n || !p) return null;
  const a = Math.max(0, Math.min(from, to));
  const b = Math.min(n - 1, Math.max(from, to));
  let touches = 0;
  let last: string | null = null;
  for (let i = a; i <= b; i++) {
    if (dec(bars[i]!.low, 'low').lte(p) && dec(bars[i]!.high, 'high').gte(p)) {
      touches++;
      last = bars[i]!.id;
    }
  }
  const latest = dec(bars[n - 1]!.close, 'close');
  return { price: p.toString(), touches, lastTouchBarId: last, latestSide: latest.gt(p) ? 'above' : latest.lt(p) ? 'below' : 'at', distancePct: pctChange(p, latest)?.toString() ?? null };
}

// ------------------------------------------------------------------------------------------------ echoes

export interface Echo {
  /** The analog window (its last candle is where the "what came next" path starts). */
  fromBarId: string;
  toBarId: string;
  /** Pearson correlation of the windows' z-normalised log returns, rounded to 3 places (1 = same shape). */
  similarity: number;
  /** Close `horizon` candles later vs the analog's last close, in percent (exact decimal string). */
  returnPct: string;
  /** Closes after the analog, as ratios to its last close: path[0] = "1", path[j] = C[e+j] / C[e]. */
  path: string[];
  /** Highest high and lowest low over the horizon, as ratios to the analog's last close. */
  maxRatio: string;
  minRatio: string;
}

export interface EchoResult {
  status: 'complete' | 'insufficient_data';
  window: number;
  horizon: number;
  /** The latest window that was matched. */
  queryFromBarId: string | null;
  queryToBarId: string | null;
  echoes: Echo[];
  /** How many echoes ended higher / lower after the horizon. */
  up: number;
  down: number;
  /** Candidate windows scored. */
  scanned: number;
}

export const ECHO_LIMITS = { minWindow: 10, maxWindow: 120, minHorizon: 3, maxHorizon: 120, maxEchoes: 3 } as const;

/**
 * Finds the past windows of `window` candles whose shape is closest to the latest `window` candles, and what the
 * next `horizon` candles did after each. Candidates must leave a full horizon after them and must not overlap the
 * latest window or each other (centres at least window/2 apart).
 */
export function findEchoes(bars: readonly Bar[], opts: { window?: number; horizon?: number; count?: number } = {}): EchoResult {
  const W = Math.round(Math.min(ECHO_LIMITS.maxWindow, Math.max(ECHO_LIMITS.minWindow, opts.window ?? 30)));
  const H = Math.round(Math.min(ECHO_LIMITS.maxHorizon, Math.max(ECHO_LIMITS.minHorizon, opts.horizon ?? 20)));
  const K = Math.round(Math.min(ECHO_LIMITS.maxEchoes, Math.max(1, opts.count ?? 3)));
  const n = bars.length;
  const empty = (scanned = 0): EchoResult => ({ status: 'insufficient_data', window: W, horizon: H, queryFromBarId: null, queryToBarId: null, echoes: [], up: 0, down: 0, scanned });
  // Window i..i+W-1 needs W returns, so W+1 closes; a candidate also needs H closes after it.
  if (n < 2 * W + H + 2) return empty();

  const closes = bars.map((b) => dec(b.close, 'close'));
  // Shape uses log returns in float64 (a ranking score only).
  const r: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const a = closes[i - 1]!.toNumber();
    const b = closes[i]!.toNumber();
    r[i] = a > 0 && b > 0 ? Math.log(b / a) : 0;
  }
  const zWindow = (end: number): number[] | null => {
    const xs = r.slice(end - W + 1, end + 1);
    const mean = xs.reduce((s, x) => s + x, 0) / W;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / W);
    return sd > 0 ? xs.map((x) => (x - mean) / sd) : null;
  };
  const last = n - 1;
  const q = zWindow(last);
  if (!q) return empty();

  const scored: Array<{ end: number; score: number }> = [];
  // Candidate window ends at e (returns e-W+1..e, so closes e-W..e). Its horizon e+1..e+H must end before the
  // latest window's first close (last-W), so the echo never reuses the candles being matched.
  for (let e = W; e + H <= last - W; e++) {
    const z = zWindow(e);
    if (!z || closes[e]!.isZero()) continue;
    let s = 0;
    for (let k = 0; k < W; k++) s += q[k]! * z[k]!;
    scored.push({ end: e, score: s / W });
  }
  if (!scored.length) return empty();
  scored.sort((x, y) => y.score - x.score || y.end - x.end);
  const picks: number[] = [];
  for (const c of scored) {
    if (picks.length >= K) break;
    if (picks.every((p) => Math.abs(p - c.end) >= W / 2)) picks.push(c.end);
  }

  const echoes = picks.map((e): Echo => {
    const base = closes[e]!;
    const path: string[] = [];
    let max = new D(1);
    let min = new D(1);
    for (let j = 0; j <= H; j++) {
      path.push(closes[e + j]!.div(base).toString());
      if (j > 0) {
        const h = dec(bars[e + j]!.high, 'high').div(base);
        const l = dec(bars[e + j]!.low, 'low').div(base);
        if (h.gt(max)) max = h;
        if (l.lt(min)) min = l;
      }
    }
    const score = scored.find((s) => s.end === e)!.score;
    return {
      fromBarId: bars[e - W]!.id,
      toBarId: bars[e]!.id,
      similarity: Math.round(Math.max(-1, Math.min(1, score)) * 1000) / 1000,
      returnPct: pctChange(base, closes[e + H]!)!.toString(),
      path,
      maxRatio: max.toString(),
      minRatio: min.toString(),
    };
  });
  return {
    status: 'complete',
    window: W,
    horizon: H,
    queryFromBarId: bars[last - W]!.id,
    queryToBarId: bars[last]!.id,
    echoes,
    up: echoes.filter((x) => new D(x.returnPct).gt(0)).length,
    down: echoes.filter((x) => new D(x.returnPct).lt(0)).length,
    scanned: scored.length,
  };
}
