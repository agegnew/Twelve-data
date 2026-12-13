// Hand-built bar fixtures for engine tests. Every expected value in the tests is worked out by hand in comments;
// nothing here derives expectations from the code under test.
import type { Bar, BarQuality, Policy } from '@trace/contracts';
import { D } from '../src/index.ts';

export const STRICT: Policy = { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' };
export const LOOSE_GAPS: Policy = { barPolicy: 'ended_provider_reconciled', gapPolicy: 'available_bars' };

export const SETTLED: BarQuality = { phase: 'interval_ended', observedCoverage: 'unknown', reconciliation: 'provider_reconciled', reasons: [] };
export const FORMING: BarQuality = { phase: 'forming', observedCoverage: 'partial', reconciliation: 'pending', reasons: [] };

const START = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

export interface BarSpec {
  close: string;
  open?: string;
  high?: string;
  low?: string;
  quality?: BarQuality;
}

/** Contiguous one-minute bars b001, b002, … from close strings (or full specs). O/H/L default to the close. */
export function series(specs: ReadonlyArray<string | BarSpec>): Bar[] {
  return specs.map((s, i) => {
    const spec: BarSpec = typeof s === 'string' ? { close: s } : s;
    return {
      id: `b${String(i + 1).padStart(3, '0')}`,
      time: { kind: 'instant', timestamp: iso(START + i * MINUTE) },
      endAt: iso(START + (i + 1) * MINUTE),
      open: spec.open ?? spec.close,
      high: spec.high ?? spec.close,
      low: spec.low ?? spec.close,
      close: spec.close,
      volume: null,
      volumeMeaning: 'unavailable',
      origin: 'provider_history',
      quality: spec.quality ?? SETTLED,
    };
  });
}

/** Moves bar i (and every later bar) one minute later, leaving a missing interval before it. */
export function withGapBefore(bars: Bar[], i: number): Bar[] {
  return bars.map((b, k) => {
    if (k < i || b.time.kind !== 'instant') return b;
    const t = Date.parse(b.time.timestamp) + MINUTE;
    return { ...b, time: { kind: 'instant', timestamp: iso(t) }, endAt: iso(t + MINUTE) };
  });
}

export function withQuality(bars: Bar[], i: number, quality: BarQuality): Bar[] {
  return bars.map((b, k) => (k === i ? { ...b, quality } : b));
}

/** An ended bar Trace built from stream ticks and the provider has not reconciled yet (as the live server makes). */
export const STREAM_ENDED: BarQuality = { phase: 'interval_ended', observedCoverage: 'continuous_connection', reconciliation: 'pending', reasons: [] };
export const PROVISIONAL: Policy = { barPolicy: 'allow_provisional', gapPolicy: 'require_covered_window' };
export const PROVISIONAL_LOOSE_GAPS: Policy = { barPolicy: 'allow_provisional', gapPolicy: 'available_bars' };

/** Marks bars at the given indices as stream aggregates (origin stream_aggregate) with the given quality. */
export function asStream(bars: Bar[], indices: readonly number[], quality: BarQuality = STREAM_ENDED): Bar[] {
  return bars.map((b, k) => (indices.includes(k) ? { ...b, origin: 'stream_aggregate', quality } : b));
}

/**
 * Provider daily bars (time.kind session_date) on the given dates, ids d<YYYYMMDD>. endAt is the next calendar day's
 * UTC midnight, as the server builds it for a UTC-calendar series. O/H/L default to the close.
 */
export function daily(rows: ReadonlyArray<[date: string, close: string]>): Bar[] {
  return rows.map(([date, close]) => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    return {
      id: `d${date.replace(/-/g, '')}`,
      time: { kind: 'session_date', date },
      endAt: iso(Date.UTC(y, m - 1, d + 1)),
      open: close,
      high: close,
      low: close,
      close,
      volume: null,
      volumeMeaning: 'unavailable',
      origin: 'provider_history',
      quality: SETTLED,
    };
  });
}

/** Provider intraday bars at explicit UTC start times (ISO), each `minutes` long, ids h001, h002, … */
export function intraday(rows: ReadonlyArray<[start: string, close: string]>, minutes = 60): Bar[] {
  return rows.map(([start, close], i) => {
    const ms = Date.parse(start);
    return {
      id: `h${String(i + 1).padStart(3, '0')}`,
      time: { kind: 'instant', timestamp: iso(ms) },
      endAt: iso(ms + minutes * MINUTE),
      open: close,
      high: close,
      low: close,
      close,
      volume: null,
      volumeMeaning: 'unavailable',
      origin: 'provider_history',
      quality: SETTLED,
    };
  });
}

/** Exact decimal equality (so "1901" equals "1901.00"); a null on either side is only equal to null. */
export function decEq(actual: string | null | undefined, expected: string | null): boolean {
  if (expected === null || actual === null || actual === undefined) return actual === expected;
  return new D(actual).eq(new D(expected));
}

export function operandMap(operands: ReadonlyArray<{ name: string; value: string }>): Record<string, string> {
  return Object.fromEntries(operands.map((o) => [o.name, o.value]));
}
