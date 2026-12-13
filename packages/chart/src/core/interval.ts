// Interval math: parsing "5m" / "1h" / "1D", bucketing a time into its candle, and aggregating candles into a
// coarser timeframe. Pure functions over UTC milliseconds.
import type { Bar } from './types.ts';

export const SECOND = 1_000;
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const WEEK = 7 * DAY;

const UNIT: Record<string, number> = { s: SECOND, m: MINUTE, min: MINUTE, h: HOUR, d: DAY, w: WEEK };

/** "1m", "5min", "1h", "4h", "1D", "1W" or a number of milliseconds. */
export function parseInterval(v: string | number): number {
  if (typeof v === 'number') {
    if (!(v > 0) || !Number.isFinite(v)) throw new Error(`Invalid interval ${v}`);
    return v;
  }
  const m = /^(\d+)\s*(s|m|min|h|d|w)?$/i.exec(v.trim());
  if (!m) throw new Error(`Invalid interval "${v}"`);
  const unit = UNIT[(m[2] ?? 'm').toLowerCase()]!;
  const ms = Number(m[1]) * unit;
  if (!(ms > 0)) throw new Error(`Invalid interval "${v}"`);
  return ms;
}

export function formatInterval(ms: number): string {
  if (ms % WEEK === 0) return `${ms / WEEK}W`;
  if (ms % DAY === 0) return `${ms / DAY}D`;
  if (ms % HOUR === 0) return `${ms / HOUR}h`;
  if (ms % MINUTE === 0) return `${ms / MINUTE}m`;
  return `${ms / SECOND}s`;
}

/**
 * The open time of the bucket that contains `time`. `phase` aligns buckets to a known bar (US stocks' hourly bars
 * open at 09:30, not 09:00): buckets are phase + k·interval. Weeks start on Monday UTC.
 */
export function bucketStart(time: number, intervalMs: number, phase = 0): number {
  if (intervalMs === WEEK) {
    const day = Math.floor(time / DAY);
    const monday = day - ((day + 3) % 7); // 1970-01-01 was a Thursday
    return monday * DAY;
  }
  return Math.floor((time - phase) / intervalMs) * intervalMs + phase;
}

/** Candles of `bars` (sorted by time) merged into buckets of `intervalMs`. Volume sums; missing volume stays missing. */
export function aggregate(bars: readonly Bar[], intervalMs: number, phase = 0): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null;
  for (const b of bars) {
    const t = bucketStart(b.time, intervalMs, phase);
    if (cur && cur.time === t) {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      if (b.volume !== undefined) cur.volume = (cur.volume ?? 0) + b.volume;
    } else {
      cur = { time: t, open: b.open, high: b.high, low: b.low, close: b.close, ...(b.volume !== undefined ? { volume: b.volume } : {}) };
      out.push(cur);
    }
  }
  return out;
}
