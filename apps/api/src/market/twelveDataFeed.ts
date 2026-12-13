import type { Bar, SeriesIdentity } from '@trace/contracts';
import { bucketBar, normalizeDecimal, PROVIDER_FORMING, RECONCILED, validOhlcDecimal } from './bars.ts';
import { curatedHint } from './catalog.ts';
import { type Bucket, INTERVAL_MS, type IntervalId, instantBucket, isDailyInterval, safeTimeZone, sessionBucket } from './intervals.ts';
import { barStartMs } from './seriesBuffer.ts';
import type { TdMeta, TdRow } from './tdClient.ts';

export { UpstreamError } from './tdClient.ts';

// Twelve Data series identity and row normalization. The live upstream (stream/poll, aggregation, reconciliation)
// lives in liveSeries.ts; REST access in tdClient.ts.

export function twelveDataSeriesKey(symbol: string, interval: string): string {
  return `ser_td_${symbol.replace(/[^A-Za-z0-9]/g, '-')}_${interval}`;
}

/** Initial identity from configuration and the curated catalogue; refined from the provider's meta block on load. */
export function provisionalIdentity(symbol: string, interval: string): SeriesIdentity {
  const hint = curatedHint(symbol);
  const quote = symbol.includes('/') ? symbol.split('/')[1]! : 'USD';
  return {
    seriesKey: twelveDataSeriesKey(symbol, interval),
    provider: 'twelve_data',
    symbol,
    venue: null,
    assetType: hint?.assetType ?? 'unknown',
    currency: quote.slice(0, 12),
    exchangeTimezone: hint?.timeZone ?? 'UTC',
    interval,
    sessionPolicy: 'provider_default',
    adjustment: 'provider_default',
    priceBasis: 'provider_ohlc',
  };
}

type MutableIdentity = { -readonly [K in keyof SeriesIdentity]: SeriesIdentity[K] };

/** Copies what the provider's meta block says about venue, type, currency and exchange time zone. */
export function refineIdentity(identity: SeriesIdentity, meta: TdMeta): void {
  const id = identity as MutableIdentity;
  if (meta.exchange) id.venue = meta.exchange.slice(0, 64);
  if (meta.type) id.assetType = meta.type.toLowerCase().replace(/\s+/g, '_').slice(0, 32);
  // Only meta.currency is a code; crypto/FX meta has currency_quote as a full name ("US Dollar").
  if (meta.currency) id.currency = meta.currency.slice(0, 12);
  if (meta.exchange_timezone) id.exchangeTimezone = safeTimeZone(meta.exchange_timezone).slice(0, 64);
}

/** The bucket a provider row describes: "YYYY-MM-DD HH:mm:ss" (UTC, intraday) or "YYYY-MM-DD" (session date). */
export function rowBucket(datetime: string, interval: IntervalId, timeZone: string): Bucket | null {
  if (isDailyInterval(interval)) {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(datetime);
    return m ? sessionBucket(m[1]!, timeZone) : null;
  }
  const startMs = Date.parse(`${datetime.trim().replace(' ', 'T')}Z`);
  return Number.isFinite(startMs) ? instantBucket(startMs, INTERVAL_MS[interval]) : null;
}

/**
 * Provider rows -> normalized bars in time order. Rows whose interval has not ended at `nowMs` stay provisional
 * (forming, pending). Malformed rows are dropped rather than guessed.
 */
export function rowsToBars(rows: TdRow[], interval: IntervalId, timeZone: string, nowMs: number): Bar[] {
  const out: Bar[] = [];
  for (const v of rows) {
    const bucket = rowBucket(v.datetime, interval, timeZone);
    const o = normalizeDecimal(v.open);
    const h = normalizeDecimal(v.high);
    const l = normalizeDecimal(v.low);
    const c = normalizeDecimal(v.close);
    if (!bucket || !o || !h || !l || !c || !validOhlcDecimal(o, h, l, c)) continue;
    const vol = v.volume !== undefined ? normalizeDecimal(v.volume) : null;
    const ended = bucket.endMs <= nowMs;
    out.push(bucketBar(bucket, { open: o, high: h, low: l, close: c }, vol && !vol.startsWith('-') ? vol : null, 'provider_history', ended ? RECONCILED : PROVIDER_FORMING));
  }
  out.sort((a, b) => barStartMs(a) - barStartMs(b));
  return out;
}
