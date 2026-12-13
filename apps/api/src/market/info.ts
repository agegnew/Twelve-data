import type { Bar } from '@trace/contracts';
import { D } from '@trace/engine';
import { normalizeDecimal } from './bars.ts';
import { curatedHint, isStressSeriesKey } from './catalog.ts';
import { type CreditCounters, utcDayOf } from './creditGovernor.ts';
import { isoSeconds } from './intervals.ts';
import { barStartMs, type SeriesBuffer } from './seriesBuffer.ts';
import { type TwelveDataClient, UpstreamError } from './tdClient.ts';

/**
 * A quote is context, not the chart: the strip's price comes from the chart, and what the quote adds (previous close,
 * 52-week range) changes once a day. One fetch per symbol per 15 minutes at most (4 credits an hour per open symbol).
 */
const QUOTE_TTL_MS = 15 * 60_000;
/**
 * Whether a stock exchange is open, and the time to its next open or close: one fetch per exchange per 5 minutes,
 * whether it succeeds or fails (on failure the label falls back to the quote's own is_market_open).
 */
const MARKET_STATE_TTL_MS = 5 * 60_000;
const SEARCH_TTL_MS = 10 * 60_000;
const USAGE_TTL_MS = 60_000;
const MAX_CACHE = 500;

export interface MarketQuote {
  seriesKey: string;
  symbol: string;
  status: 'ok' | 'unavailable';
  reason: string | null;
  last: string | null;
  change: string | null;
  percentChange: string | null;
  previousClose: string | null;
  fiftyTwoWeek: { low: string; high: string } | null;
  /** The provider's current daily candle (exchange day; UTC day for crypto), when it reports one. */
  day: { high: string; low: string; volume: string | null } | null;
  isMarketOpen: boolean | null;
  /** e.g. 'Crypto · 24/7', 'NASDAQ closed · opens in 50h 05m', 'Synthetic · not market data'. */
  marketLabel: string;
  asOf: string | null;
  source: 'twelve_data' | 'synthetic_fixture';
  synthetic: boolean;
}

export interface SearchItem {
  symbol: string;
  name: string | null;
  exchange: string | null;
  micCode: string | null;
  country: string | null;
  currency: string | null;
  type: string | null;
  /** From show_plan=true: the plan level the provider says this symbol needs. */
  access: { global: string | null; plan: string | null } | null;
  /** Trace streams this symbol (curated). Others are informational only. */
  streamed: boolean;
  /** Series to open when streamed (the symbol's default interval). */
  seriesKey: string | null;
}

export interface SearchResult {
  query: string;
  status: 'ok' | 'unavailable';
  reason: string | null;
  note: string;
  items: SearchItem[];
}

export interface UsageResult {
  status: 'ok' | 'unavailable';
  reason: string | null;
  provider: { currentUsage: number | null; planLimit: number | null; dailyUsage: number | null; planDailyLimit: number | null; planCategory: string | null; asOf: string | null } | null;
  governor: CreditCounters | null;
}

/** What the info service needs from the registry (kept narrow to avoid a dependency cycle). */
export interface InfoHost {
  td: TwelveDataClient | null;
  /** Curated default series key for a symbol, or undefined when Trace does not stream it. */
  defaultSeriesKeyFor(symbol: string): string | undefined;
  liveSymbolFor(seriesKey: string): string | undefined;
  syntheticBuffer(seriesKey: string): SeriesBuffer | undefined;
  assetTypeFor(seriesKey: string): string | null;
  /** The provider's reason when this key cannot load the symbol (no upstream call is made then). */
  unavailableReason(symbol: string): string | null;
}

/** A cached quote: the provider's figures, plus what is needed to label the market freshly on every read. */
interface CachedQuote {
  quote: Omit<MarketQuote, 'seriesKey' | 'isMarketOpen' | 'marketLabel'>;
  assetType: string | null;
  exchange: string | null;
  mic: string | null;
  /** The quote's own is_market_open, used when no fresher market state is known. */
  isOpen: boolean | null;
}

interface CacheEntry<T> {
  expiresAt: number;
  value: Promise<T>;
}

class TtlCache<T> {
  private readonly map = new Map<string, CacheEntry<T>>();
  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number,
    /** How long a failure is kept (callers get the same rejection meanwhile); 0: not cached, the next read retries. */
    private readonly failureTtlMs = 0,
  ) {}
  /** Single-flight: concurrent callers share one upstream request. Failures are kept for failureTtlMs only. */
  get(key: string, load: () => Promise<T>): Promise<T> {
    const t = this.now();
    const hit = this.map.get(key);
    if (hit && hit.expiresAt > t) return hit.value;
    const value = load();
    const entry: CacheEntry<T> = { expiresAt: t + this.ttlMs, value };
    this.map.set(key, entry);
    value.catch(() => {
      if (this.map.get(key) !== entry) return;
      if (this.failureTtlMs > 0) entry.expiresAt = this.now() + this.failureTtlMs;
      else this.map.delete(key);
    });
    if (this.map.size > MAX_CACHE) this.map.delete(this.map.keys().next().value as string);
    return value;
  }
}

export const SEARCH_NOTE =
  "Trace streams only its curated instruments, so visitors can't spend this server's Twelve Data credits. Other results are listed for information.";

function str(v: unknown, max = 64): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}
function count(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}
function unixIso(v: unknown): string | null {
  const n = count(v);
  return n !== null && n > 0 ? isoSeconds(n * 1000) : null;
}

/** "50:05:12" -> "50h 05m"; "00:42:10" -> "42m". */
export function formatDuration(hms: unknown): string | null {
  if (typeof hms !== 'string') return null;
  const m = /^(\d+):(\d{2}):(\d{2})$/.exec(hms.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h > 0 ? `${h}h ${String(min).padStart(2, '0')}m` : `${min}m`;
}

/**
 * Read-only market context for the chart header and settings: quote strip, symbol search, credit usage. All upstream
 * calls go through the credit governor at background priority, so they can never take the credits the live chart
 * needs, and are cached (quote 15 min per symbol, market state 5 min per exchange, search 10 min per query, usage
 * 60 s). The quote strip shows the chart's own last close; the quote adds the previous close, the 52-week range and
 * the market state. The market label and open flag are worked out on every read, so a stock's open/closed state is
 * never older than the 5-minute market state. Prices stay decimal strings exactly as the provider sent them.
 */
export class MarketInfoService {
  private readonly quotes: TtlCache<CachedQuote>;
  private readonly states: TtlCache<Record<string, unknown> | null>;
  private readonly searches: TtlCache<SearchResult>;
  private readonly usages: TtlCache<UsageResult['provider']>;

  constructor(
    private readonly host: InfoHost,
    private readonly now: () => number = Date.now,
  ) {
    this.quotes = new TtlCache(QUOTE_TTL_MS, now);
    // A failed market_state is kept as long as a good one: every quote read asks for the state, so without this a
    // failing exchange (network, 5xx, a plan refusal) would cost a credit per read. The label falls back meanwhile.
    this.states = new TtlCache(MARKET_STATE_TTL_MS, now, MARKET_STATE_TTL_MS);
    this.searches = new TtlCache(SEARCH_TTL_MS, now);
    this.usages = new TtlCache(USAGE_TTL_MS, now);
  }

  /** Undefined when the series is not one Trace serves. */
  async quote(seriesKey: string): Promise<MarketQuote | undefined> {
    const synthetic = this.host.syntheticBuffer(seriesKey);
    if (synthetic) return syntheticQuote(synthetic, this.now());
    const symbol = this.host.liveSymbolFor(seriesKey);
    if (!symbol) return undefined;
    const td = this.host.td;
    const empty = (reason: string): MarketQuote => ({
      seriesKey,
      symbol,
      status: 'unavailable',
      reason,
      last: null,
      change: null,
      percentChange: null,
      previousClose: null,
      fiftyTwoWeek: null,
      day: null,
      isMarketOpen: null,
      marketLabel: symbol,
      asOf: null,
      source: 'twelve_data',
      synthetic: false,
    });
    if (!td) return empty('Twelve Data is not enabled on this server.');
    const refused = this.host.unavailableReason(symbol);
    if (refused) return empty(`Not available with this Twelve Data key: ${refused}`);
    let cached: CachedQuote;
    try {
      cached = await this.quotes.get(symbol, () => this.fetchQuote(td, seriesKey, symbol));
    } catch (err) {
      return empty(err instanceof UpstreamError ? err.message : 'Quote unavailable');
    }
    const market = await this.marketState(td, cached);
    return { ...cached.quote, seriesKey, isMarketOpen: market.open, marketLabel: market.label };
  }

  private async fetchQuote(td: TwelveDataClient, seriesKey: string, symbol: string): Promise<CachedQuote> {
    const q = (await td.get('quote', { symbol }, 'background')) as Record<string, unknown>;
    const ftw = q.fifty_two_week && typeof q.fifty_two_week === 'object' ? (q.fifty_two_week as Record<string, unknown>) : null;
    const low = ftw ? normalizeDecimal(ftw.low) : null;
    const high = ftw ? normalizeDecimal(ftw.high) : null;
    const dayHigh = normalizeDecimal(q.high);
    const dayLow = normalizeDecimal(q.low);
    return {
      quote: {
        symbol,
        status: 'ok',
        reason: null,
        last: normalizeDecimal(q.close),
        change: normalizeDecimal(q.change),
        percentChange: normalizeDecimal(q.percent_change),
        previousClose: normalizeDecimal(q.previous_close),
        fiftyTwoWeek: low && high ? { low, high } : null,
        day: dayHigh && dayLow ? { high: dayHigh, low: dayLow, volume: normalizeDecimal(q.volume) } : null,
        asOf: unixIso(q.last_quote_at) ?? unixIso(q.timestamp),
        source: 'twelve_data',
        synthetic: false,
      },
      assetType: this.host.assetTypeFor(seriesKey) ?? curatedHint(symbol)?.assetType ?? null,
      exchange: str(q.exchange),
      mic: str(q.mic_code, 16),
      isOpen: typeof q.is_market_open === 'boolean' ? q.is_market_open : null,
    };
  }

  /** Open flag and label for the strip. A stock exchange's state comes from market_state (5 min cache) when known. */
  private async marketState(td: TwelveDataClient, c: CachedQuote): Promise<{ open: boolean | null; label: string }> {
    const { assetType, exchange, mic, isOpen } = c;
    if (assetType === 'digital_currency') return { open: isOpen, label: 'Crypto · 24/7' };
    if (assetType === 'physical_currency') return { open: isOpen, label: isOpen === null ? 'Forex' : `Forex · ${isOpen ? 'open' : 'closed'}` };
    const name = exchange ?? 'Market';
    let state: Record<string, unknown> | null = null;
    if (mic) {
      try {
        state = await this.states.get(mic, async () => {
          const body = await td.get('market_state', { code: mic }, 'background');
          const list = Array.isArray(body) ? body : [];
          return (list.find((m) => m && typeof m === 'object' && (m as { code?: unknown }).code === mic) as Record<string, unknown> | undefined) ?? null;
        });
      } catch {
        state = null;
      }
    }
    const open = typeof state?.is_market_open === 'boolean' ? state.is_market_open : isOpen;
    if (open === null) return { open, label: name };
    const until = formatDuration(open ? state?.time_to_close : state?.time_to_open);
    return { open, label: `${name} ${open ? 'open' : 'closed'}${until ? ` · ${open ? 'closes' : 'opens'} in ${until}` : ''}` };
  }

  async search(query: string): Promise<SearchResult> {
    const td = this.host.td;
    const q = query.trim();
    if (!td) return { query: q, status: 'unavailable', reason: 'Twelve Data is not enabled on this server.', note: SEARCH_NOTE, items: [] };
    try {
      return await this.searches.get(q.toLowerCase(), async () => {
        const body = (await td.get('symbol_search', { symbol: q, outputsize: '10', show_plan: 'true' }, 'background')) as { data?: unknown };
        const rows = Array.isArray(body.data) ? body.data : [];
        const items: SearchItem[] = rows.slice(0, 10).flatMap((r): SearchItem[] => {
          if (!r || typeof r !== 'object') return [];
          const row = r as Record<string, unknown>;
          const symbol = str(row.symbol, 32);
          if (!symbol) return [];
          const access = row.access && typeof row.access === 'object' ? (row.access as Record<string, unknown>) : null;
          const seriesKey = this.host.defaultSeriesKeyFor(symbol) ?? null;
          return [
            {
              symbol,
              name: str(row.instrument_name, 120),
              exchange: str(row.exchange),
              micCode: str(row.mic_code, 16),
              country: str(row.country),
              currency: str(row.currency, 12),
              type: str(row.instrument_type),
              access: access ? { global: str(access.global), plan: str(access.plan) } : null,
              streamed: seriesKey !== null,
              seriesKey,
            },
          ];
        });
        return { query: q, status: 'ok', reason: null, note: SEARCH_NOTE, items };
      });
    } catch (err) {
      return { query: q, status: 'unavailable', reason: err instanceof UpstreamError ? err.message : 'Search unavailable', note: SEARCH_NOTE, items: [] };
    }
  }

  /** Governor counters are free; the provider block costs one credit per uncached call (omit it with includeProvider=false). */
  async usage(includeProvider: boolean): Promise<UsageResult> {
    const td = this.host.td;
    if (!td) return { status: 'unavailable', reason: 'Twelve Data is not enabled on this server.', provider: null, governor: null };
    const governor = td.governor.counters();
    if (!includeProvider) return { status: 'ok', reason: null, provider: null, governor };
    try {
      const provider = await this.usages.get('usage', async () => {
        const u = (await td.get('api_usage', {}, 'background')) as Record<string, unknown>;
        const ts = str(u.timestamp, 32);
        return {
          currentUsage: count(u.current_usage),
          planLimit: count(u.plan_limit),
          dailyUsage: count(u.daily_usage),
          planDailyLimit: count(u.plan_daily_limit),
          planCategory: str(u.plan_category, 32),
          asOf: ts && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts) ? `${ts.replace(' ', 'T')}Z` : null,
        };
      });
      // The provider's own count for the key (other servers or tools may share it): today never counts less here.
      if (provider?.dailyUsage != null && provider.asOf) td.governor.noteProviderDailyUsage(provider.dailyUsage, utcDayOf(Date.parse(provider.asOf)));
      return { status: 'ok', reason: null, provider, governor: td.governor.counters() };
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof UpstreamError ? err.message : 'Usage unavailable', provider: null, governor: td.governor.counters() };
    }
  }
}

/**
 * Quote computed from a synthetic buffer and labelled as such. The previous close is the last close before the
 * current UTC day; with less than a day of history there is none, and change stays null rather than invented.
 */
export function syntheticQuote(buffer: SeriesBuffer, nowMs: number): MarketQuote {
  const bars = buffer.current();
  const last = bars[bars.length - 1];
  const dayStart = Math.floor(nowMs / 86_400_000) * 86_400_000;
  let prev: Bar | undefined;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (barStartMs(bars[i]!) < dayStart) {
      prev = bars[i];
      break;
    }
  }
  const stress = isStressSeriesKey(buffer.seriesKey);
  let change: string | null = null;
  let percent: string | null = null;
  if (last && prev) {
    const p = new D(prev.close);
    const c = new D(last.close).minus(p);
    change = c.toString();
    percent = p.isZero() ? null : c.div(p).times(100).toDecimalPlaces(4).toString();
  }
  return {
    seriesKey: buffer.seriesKey,
    symbol: buffer.identity.symbol,
    status: last ? 'ok' : 'unavailable',
    reason: last ? null : 'No synthetic bars yet',
    last: last?.close ?? null,
    change,
    percentChange: percent,
    previousClose: prev?.close ?? null,
    fiftyTwoWeek: null,
    day: null,
    isMarketOpen: null,
    marketLabel: stress ? 'Synthetic stress test · not market data' : 'Synthetic · not market data',
    asOf: buffer.status.lastObservationAt,
    source: 'synthetic_fixture',
    synthetic: true,
  };
}
