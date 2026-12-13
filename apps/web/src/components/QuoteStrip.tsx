import { type ExchangeLatency, exchangeLatency } from '../chart/exchangeLatency.ts';
import { toggleHud } from '../chart/indicatorStore.ts';
import { D, parseDecimal, type Dec } from '@trace/engine';
import { useEffect, useRef, useState } from 'react';
import { apiRequest, ApiFailure } from '../api.ts';
import { assetGroup, fmtClock, groupDigits } from '../format.ts';
import { activeStore, useWorkspace } from '../state/workspace.ts';
import { currentIdentity } from './IntervalSwitcher.tsx';

const REFRESH_MS = 60_000;
const FLASH_MS = 300;

/** What the strip needs from GET /api/v1/market/quote, read defensively because the payload is a server extension. */
interface QuoteView {
  last: string | null;
  asOf: string | null;
  previousClose: string | null;
  low52: string | null;
  high52: string | null;
  dayHigh: string | null;
  dayLow: string | null;
  dayVolume: string | null;
  marketLabel: string | null;
  marketOpen: boolean | null;
  exchange: string | null;
  timeToOpen: string | null;
  timeToClose: string | null;
}

type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : null);
const str = (...vs: unknown[]): string | null => {
  for (const v of vs) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
};
const bool = (...vs: unknown[]): boolean | null => {
  for (const v of vs) if (typeof v === 'boolean') return v;
  return null;
};
/** A wire decimal string (numbers are accepted only when they print as a plain decimal). */
const dec = (...vs: unknown[]): string | null => {
  for (const v of vs) {
    const s = typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' ? v.trim() : null;
    if (s && parseDecimal(s)) return s;
  }
  return null;
};
const isoTime = (...vs: unknown[]): string | null => {
  for (const v of vs) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
    if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  }
  return null;
};

function normalizeQuote(body: unknown): QuoteView | null {
  const root = obj(body);
  if (!root) return null;
  const q = obj(root.quote) ?? root;
  // The market service answers 200 with status "unavailable" (and a placeholder label) when it has no quote.
  if (q.status === 'unavailable' || root.status === 'unavailable') return null;
  const w52 = obj(q.fiftyTwoWeek) ?? obj(q.fifty_two_week) ?? obj(root.fiftyTwoWeek) ?? obj(root.fifty_two_week);
  const day = obj(q.day) ?? obj(root.day);
  const m = obj(root.market) ?? obj(q.market) ?? obj(root.marketState) ?? obj(q.marketState) ?? obj(root.market_state);
  return {
    last: dec(q.close, q.price, q.last),
    asOf: isoTime(q.asOf, q.lastQuoteAt, q.last_quote_at, q.timestamp, root.fetchedAt),
    previousClose: dec(q.previousClose, q.previous_close),
    low52: dec(w52?.low),
    high52: dec(w52?.high),
    dayHigh: dec(day?.high),
    dayLow: dec(day?.low),
    dayVolume: dec(day?.volume),
    marketLabel: str(m?.label, root.marketLabel, q.marketLabel),
    marketOpen: bool(m?.isOpen, m?.is_market_open, m?.open, q.isMarketOpen, q.is_market_open),
    exchange: str(m?.name, m?.exchange, q.exchange, root.exchange),
    timeToOpen: str(m?.timeToOpen, m?.time_to_open),
    timeToClose: str(m?.timeToClose, m?.time_to_close),
  };
}

/** Quotes that answered 404/422 are not offered for that series; do not ask again this page load. */
const unsupported = new Set<string>();

function useQuote(seriesKey: string | null): QuoteView | null {
  const [state, setState] = useState<{ key: string; quote: QuoteView } | null>(null);

  useEffect(() => {
    if (!seriesKey || unsupported.has(seriesKey)) return;
    let ctrl: AbortController | null = null;
    let lastFetch = 0;
    const load = async () => {
      if (document.visibilityState !== 'visible') return;
      ctrl?.abort();
      const mine = new AbortController();
      ctrl = mine;
      lastFetch = Date.now();
      try {
        const body = await apiRequest<unknown>('GET', `/api/v1/market/quote?seriesKey=${encodeURIComponent(seriesKey)}`, undefined, mine.signal);
        const quote = normalizeQuote(body);
        if (!mine.signal.aborted && quote) setState({ key: seriesKey, quote });
      } catch (err) {
        if (mine.signal.aborted) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 422)) {
          unsupported.add(seriesKey);
          window.clearInterval(timer);
        }
        // Other failures keep the last good quote on screen and retry on the next tick.
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetch > REFRESH_MS) void load();
    };
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    document.addEventListener('visibilitychange', onVisible);
    void load();
    return () => {
      ctrl?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [seriesKey]);

  return state && state.key === seriesKey ? state.quote : null;
}

function decimalsOf(value: string): number {
  return Math.min(8, value.split('.')[1]?.length ?? 0);
}

/** Display-only rounding of a computed decimal to the price's own precision. */
const show = (d: Dec, dp: number) => groupDigits(d.toFixed(dp));
/** 1234567 → 1.23M (display only). */
const compact = (d: Dec) => {
  const units: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [v, u] of units) if (d.abs().gte(v)) return `${d.div(v).toFixed(2)}${u}`;
  return d.toFixed(0);
};

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    const on = () => setReduced(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return reduced;
}

/** Remembers the direction of the last price change and briefly flashes it. */
function usePriceFlash(price: string | null, resetKey: string | null) {
  const prev = useRef<{ key: string | null; price: string | null }>({ key: resetKey, price });
  const [dir, setDir] = useState<'up' | 'down' | null>(null);
  const [flash, setFlash] = useState(false);

  useEffect(() => {
    const before = prev.current;
    prev.current = { key: resetKey, price };
    if (before.key !== resetKey) {
      setDir(null);
      setFlash(false);
      return;
    }
    const a = parseDecimal(before.price);
    const b = parseDecimal(price);
    if (!a || !b) return;
    const c = b.cmp(a);
    if (c === 0) return;
    setDir(c > 0 ? 'up' : 'down');
    setFlash(true);
    const t = window.setTimeout(() => setFlash(false), FLASH_MS);
    return () => window.clearTimeout(t);
  }, [price, resetKey]);

  return { dir, flash };
}

function MarketPill({ label, tone }: { label: string; tone: 'open' | 'closed' | 'synthetic' }) {
  const dot = tone === 'open' ? 'bg-rise' : tone === 'synthetic' ? 'bg-warn' : 'bg-ink-400';
  const text = tone === 'synthetic' ? 'border-warn/40 text-warn' : 'border-ink-700 text-ink-300';
  return (
    <span className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs ${text}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden="true" />
      {label}
    </span>
  );
}

/** "182 ms from the exchange": shown only while exchange trades stream in (measured, p50 of recent paints). */
function ExchangeChip() {
  const [v, setV] = useState<ExchangeLatency | null>(null);
  useEffect(() => {
    const id = window.setInterval(() => setV(exchangeLatency()), 1000);
    return () => window.clearInterval(id);
  }, []);
  if (!v?.live || v.p50 === null) return null;
  return (
    <button
      type="button"
      onClick={() => toggleHud(true)}
      title={`Measured in this browser: exchange trade time to the paint that shows it. p50 ${v.p50.toFixed(0)} ms, p95 ${v.p95?.toFixed(0) ?? '–'} ms over ${v.samples} updates; clock sync ±${v.uncertainty?.toFixed(0) ?? '?'} ms. Open the speed panel.`}
      className="num ml-1 self-center rounded-full border border-lime/30 px-2 py-0.5 text-2xs whitespace-nowrap text-lime hover:bg-lime/10"
    >
      {v.p50.toFixed(0)} ms<span className="max-sm:hidden"> from exchange</span>
    </button>
  );
}

export function QuoteStrip() {
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const instruments = useWorkspace((s) => s.instruments);
  const pinned = useWorkspace((s) => s.pinned);
  useWorkspace((s) => s.marketVersion);
  const quote = useQuote(seriesKey);
  const reducedMotion = usePrefersReducedMotion();

  const store = activeStore();
  const identity = store?.identity ?? currentIdentity({ instruments, seriesKey, pinned: null });
  const lastBar = store?.bars[store.bars.length - 1];
  const fromChart = lastBar?.close ?? null;
  const price = fromChart ?? quote?.last ?? null;
  const { dir, flash } = usePriceFlash(price, seriesKey);

  if (!identity) return null;
  if (!price) {
    return (
      <section aria-label="Quote" className="flex min-h-16 items-center px-5 pt-3 pb-1 text-ink-400">
        Waiting for the first {identity.symbol} price…
      </section>
    );
  }

  const synthetic = identity.provider === 'synthetic_fixture';
  const group = assetGroup({ symbol: identity.symbol, assetType: identity.assetType, provider: identity.provider });
  const dp = decimalsOf(price);
  const last = new D(price);

  // Change versus the provider's previous close; a zero or missing previous close means no change is shown.
  const prevClose = parseDecimal(quote?.previousClose);
  const change = prevClose ? last.minus(prevClose) : null;
  const pct = change && prevClose && !prevClose.isZero() ? change.div(prevClose).times(100) : null;
  const changeTone = !change || change.isZero() ? 'text-ink-300' : change.isPositive() ? 'text-rise' : 'text-fall';
  const sign = (d: Dec) => (d.isPositive() && !d.isZero() ? '+' : '');

  const low = parseDecimal(quote?.low52);
  const high = parseDecimal(quote?.high52);
  const span = low && high ? high.minus(low) : null;
  // Number only as a CSS coordinate for the range marker.
  const rangePos = low && span && span.isPositive() ? Math.min(1, Math.max(0, Number(last.minus(low).div(span)))) : null;

  // Today's range from the provider's daily candle; the live price can run past it between quote refreshes.
  let dayHigh = parseDecimal(quote?.dayHigh);
  let dayLow = parseDecimal(quote?.dayLow);
  if (dayHigh && last.gt(dayHigh)) dayHigh = last;
  if (dayLow && last.lt(dayLow)) dayLow = last;
  const dayVolume = parseDecimal(quote?.dayVolume);

  let market: { label: string; tone: 'open' | 'closed' | 'synthetic' } | null = null;
  if (synthetic) market = { label: 'Synthetic · not market data', tone: 'synthetic' };
  else if (quote?.marketLabel) market = { label: quote.marketLabel, tone: quote.marketOpen === true ? 'open' : 'closed' };
  else if (group === 'Crypto') market = { label: 'Crypto · 24/7', tone: 'open' };
  else if (quote && quote.marketOpen !== null) {
    const venue = quote.exchange ?? identity.venue ?? 'Market';
    const when = quote.marketOpen ? (quote.timeToClose ? ` · closes in ${quote.timeToClose}` : '') : quote.timeToOpen ? ` · opens in ${quote.timeToOpen}` : '';
    market = { label: `${venue} ${quote.marketOpen ? 'open' : 'closed'}${when}`, tone: quote.marketOpen ? 'open' : 'closed' };
  }

  const sourceNote = fromChart
    ? pinned
      ? 'live price · the chart shows a snapshot'
      : synthetic
        ? 'synthetic last close'
        : lastBar?.quality.phase === 'forming'
          ? 'latest close · bar forming'
          : 'latest close'
    : quote?.asOf
      ? `quote at ${fmtClock(quote.asOf)} UTC`
      : 'quote';

  const flashClass = flash && !reducedMotion ? (dir === 'up' ? 'bg-rise/20' : 'bg-fall/20') : 'bg-transparent';
  const dirClass = dir === 'up' ? 'text-rise' : dir === 'down' ? 'text-fall' : 'text-ink-100';

  return (
    <section aria-label={`${identity.symbol} quote`} className="flex min-h-16 shrink-0 flex-wrap items-center gap-x-6 gap-y-1.5 px-5 pt-3 pb-1">
      <div className="flex items-baseline gap-2">
        <span
          className={`num rounded-md px-1 text-[30px] leading-9 font-semibold tracking-[-0.02em] transition-[background-color] duration-300 ${flashClass} ${dirClass}`}
          title={`Exact value ${price} ${identity.currency}`}
        >
          {groupDigits(price)}
        </span>
        {dir && (
          <span className={`text-2xs ${dirClass}`} aria-hidden="true">
            {dir === 'up' ? '▲' : '▼'}
          </span>
        )}
        <span className="text-2xs text-ink-400">
          {identity.currency} · {sourceNote}
        </span>
        <ExchangeChip />
      </div>

      {change && (
        <p className={`num rounded-full px-2.5 py-0.5 text-[13px] font-medium ${changeTone} bg-current/10`}>
          {sign(change)}
          {show(change, dp)}
          {pct && ` (${sign(pct)}${pct.toFixed(2)}%)`}
          <span className="ml-1.5 text-2xs text-ink-400">vs previous close {groupDigits(quote!.previousClose!)}</span>
        </p>
      )}

      {dayHigh && dayLow && (
        <dl className="flex items-center gap-4 text-2xs" title="Today's range from the provider's daily candle (UTC day for crypto)">
          <div className="flex items-baseline gap-1.5">
            <dt className="text-ink-400">Day high</dt>
            <dd className="num text-[13px] font-medium text-ink-100">{show(dayHigh, dp)}</dd>
          </div>
          <div className="flex items-baseline gap-1.5">
            <dt className="text-ink-400">Day low</dt>
            <dd className="num text-[13px] font-medium text-ink-100">{show(dayLow, dp)}</dd>
          </div>
          {dayVolume && !dayVolume.isZero() && (
            <div className="flex items-baseline gap-1.5 max-lg:hidden">
              <dt className="text-ink-400">Volume</dt>
              <dd className="num text-[13px] font-medium text-ink-100">{compact(dayVolume)}</dd>
            </div>
          )}
        </dl>
      )}

      {low && high && rangePos !== null && (
        <div
          className="flex items-center gap-2 text-2xs text-ink-400 max-sm:hidden"
          role="img"
          aria-label={`52-week range from ${quote!.low52} to ${quote!.high52}; the last price sits at ${Math.round(rangePos * 100)}% of it`}
        >
          <span>52-week</span>
          <span className="num">{show(low, dp)}</span>
          <span className="relative h-1 w-28 rounded-full bg-ink-700" aria-hidden="true">
            <span className="absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded bg-ink-100" style={{ left: `${rangePos * 100}%` }} />
          </span>
          <span className="num">{show(high, dp)}</span>
        </div>
      )}

      {market && <MarketPill label={market.label} tone={market.tone} />}
    </section>
  );
}
