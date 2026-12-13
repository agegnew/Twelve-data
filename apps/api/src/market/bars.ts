import type { Bar, BarQuality } from '@trace/contracts';
import { D } from '@trace/engine';
import { type Bucket, instantBarId, instantBucket, isoSeconds } from './intervals.ts';

export { INTERVAL_MS, isoSeconds } from './intervals.ts';

/** Stable bar identity within a series: its opening instant in epoch seconds. */
export function barIdFor(startMs: number): string {
  return instantBarId(startMs);
}

/** Builds an intraday bar (time.kind 'instant'). */
export function makeBar(args: {
  startMs: number;
  intervalMs: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume?: string | null;
  origin: Bar['origin'];
  quality: BarQuality;
}): Bar {
  return bucketBar(instantBucket(args.startMs, args.intervalMs), args, args.volume ?? null, args.origin, args.quality);
}

/** Builds a bar for any bucket (intraday instant or exchange-local session date). */
export function bucketBar(
  bucket: Bucket,
  ohlc: { open: string; high: string; low: string; close: string },
  volume: string | null,
  origin: Bar['origin'],
  quality: BarQuality,
): Bar {
  return {
    id: bucket.id,
    time: bucket.time,
    endAt: isoSeconds(bucket.endMs),
    open: ohlc.open,
    high: ohlc.high,
    low: ohlc.low,
    close: ohlc.close,
    volume,
    volumeMeaning: volume ? 'interval' : 'unavailable',
    origin,
    quality,
  };
}

export const RECONCILED: BarQuality = Object.freeze({
  phase: 'interval_ended',
  observedCoverage: 'unknown',
  reconciliation: 'provider_reconciled',
  reasons: [],
}) as BarQuality;

/** A provider row whose interval has not ended yet. */
export const PROVIDER_FORMING: BarQuality = Object.freeze({
  phase: 'forming',
  observedCoverage: 'unknown',
  reconciliation: 'pending',
  reasons: ['PROVIDER_FORMING_BAR'],
}) as BarQuality;

/** Normalizes a provider number/string to a plain decimal string, or null if it is not a finite plain decimal. */
export function normalizeDecimal(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).trim();
  if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(s)) {
    // Accept a leading-zero form such as "047.1" only after canonicalizing simple cases.
    const m = /^(-?)0+([0-9]+(\.[0-9]+)?)$/.exec(s);
    if (m) return `${m[1]}${m[2]}`;
    return null;
  }
  return s;
}

/** OHLC sanity: low <= open, close <= high, all positive. */
export function validOhlc(o: number, h: number, l: number, c: number): boolean {
  return [o, h, l, c].every((v) => Number.isFinite(v) && v > 0) && l <= h && l <= o && l <= c && o <= h && c <= h;
}

/** OHLC sanity on exact decimals (no binary rounding can flip a comparison). */
export function validOhlcDecimal(o: string, h: string, l: string, c: string): boolean {
  const [O, H, L, C] = [new D(o), new D(h), new D(l), new D(c)];
  return [O, H, L, C].every((v) => v.isFinite() && v.greaterThan(0)) && L.lte(H) && L.lte(O) && L.lte(C) && O.lte(H) && C.lte(H);
}

/** Larger of two decimal strings (exact). */
export function maxDec(a: string, b: string): string {
  return new D(b).greaterThan(a) ? b : a;
}

/** Smaller of two decimal strings (exact). */
export function minDec(a: string, b: string): string {
  return new D(b).lessThan(a) ? b : a;
}
