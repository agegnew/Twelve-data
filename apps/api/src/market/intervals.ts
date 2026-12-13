import type { BarTime } from '@trace/contracts';

// Bar intervals Trace can serve, and the bucket arithmetic shared by history parsing and live aggregation.
// Intraday buckets are UTC instants on the provider's grid (phase offset learned from history, e.g. US stocks
// start 1h bars at :30). Daily buckets are exchange-local session dates and never become UTC midnight.

export const SUPPORTED_INTERVALS = ['1min', '5min', '15min', '30min', '45min', '1h', '2h', '4h', '1day'] as const;
export type IntervalId = (typeof SUPPORTED_INTERVALS)[number];

export const INTERVAL_MS: Record<IntervalId, number> = {
  '1min': 60_000,
  '5min': 300_000,
  '15min': 900_000,
  '30min': 1_800_000,
  '45min': 2_700_000,
  '1h': 3_600_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '1day': 86_400_000,
};

export function isSupportedInterval(s: string): s is IntervalId {
  return (SUPPORTED_INTERVALS as readonly string[]).includes(s);
}

export function isDailyInterval(interval: string): boolean {
  return interval === '1day';
}

/** One bar slot: its stable id, the instants it covers and its wire time. */
export interface Bucket {
  id: string;
  startMs: number;
  endMs: number;
  time: BarTime;
}

export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/** Stable identity of an intraday bar within a series: its opening instant in epoch seconds. */
export function instantBarId(startMs: number): string {
  return `b${Math.floor(startMs / 1000)}`;
}

/** Stable identity of a session-date bar, e.g. d20261211. */
export function sessionBarId(date: string): string {
  return `d${date.replaceAll('-', '')}`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** A valid IANA zone name, or UTC when the provider gave none or an unknown one. */
export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  try {
    formatterFor(tz);
    return tz;
  } catch {
    return 'UTC';
  }
}

function wallClock(ms: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return { y: parts.year!, mo: parts.month!, d: parts.day!, h: parts.hour!, mi: parts.minute!, s: parts.second! };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Calendar date (YYYY-MM-DD) of an instant in a time zone. */
export function zonedDate(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  return `${pad(w.y, 4)}-${pad(w.mo)}-${pad(w.d)}`;
}

function zoneOffsetMs(ms: number, timeZone: string): number {
  const w = wallClock(ms, timeZone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant at which a calendar date begins in a time zone (DST-aware). */
export function zonedMidnightMs(date: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall;
  for (let i = 0; i < 3; i++) {
    const next = wall - zoneOffsetMs(guess, timeZone);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function sessionBucket(date: string, timeZone: string): Bucket {
  return {
    id: sessionBarId(date),
    startMs: zonedMidnightMs(date, timeZone),
    endMs: zonedMidnightMs(addDays(date, 1), timeZone),
    time: { kind: 'session_date', date },
  };
}

export function instantBucket(startMs: number, intervalMs: number): Bucket {
  return { id: instantBarId(startMs), startMs, endMs: startMs + intervalMs, time: { kind: 'instant', timestamp: isoSeconds(startMs) } };
}

/** Grid phase of a provider bar start, so live buckets line up with the provider's own bars. */
export function phaseOf(startMs: number, intervalMs: number): number {
  return ((startMs % intervalMs) + intervalMs) % intervalMs;
}

/** The bucket that contains instant tMs. */
export function bucketAt(interval: IntervalId, tMs: number, opts: { timeZone: string; phaseMs: number }): Bucket {
  if (isDailyInterval(interval)) return sessionBucket(zonedDate(tMs, opts.timeZone), opts.timeZone);
  const size = INTERVAL_MS[interval];
  const start = Math.floor((tMs - opts.phaseMs) / size) * size + opts.phaseMs;
  return instantBucket(start, size);
}
