// Market data layer tests: fake Twelve Data (fetch + WebSocket), fake clock, no network.
// Provider payloads below are hand-written test fixtures shaped like the documented API, not recorded data.
import { emptyView, type Bar } from '@trace/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { STRESS_IDENTITY } from '../src/market/catalog.ts';
import { CreditGovernor } from '../src/market/creditGovernor.ts';
import { addDays, bucketAt, zonedDate } from '../src/market/intervals.ts';
import { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import { type FetchLike, TwelveDataClient, UpstreamError } from '../src/market/tdClient.ts';
import type { SocketFactory, SocketLike } from '../src/market/tdSocket.ts';
import { twelveDataSeriesKey as key } from '../src/market/twelveDataFeed.ts';

const ORIGIN = 'http://localhost:5173';
const T0 = Date.parse('2026-12-12T12:02:30Z');
const log = { info: () => {}, warn: () => {} };
const IMS: Record<string, number> = { '1min': 60_000, '5min': 300_000, '15min': 900_000, '1h': 3_600_000 };
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

type Ohlc = { open: string; high: string; low: string; close: string };
interface FakeOptions {
  /** symbol -> provider message for a 401 refusal (like the demo key and ETH/USD). */
  refuse?: Record<string, string>;
  timeZone?: Record<string, string>;
  bar?: (symbol: string, interval: string, label: string) => Ohlc | undefined;
  other?: (path: string, p: URLSearchParams) => { status?: number; json: unknown } | undefined;
}

function fakeTwelveData(opts: FakeOptions = {}) {
  const calls: Array<{ path: string; params: URLSearchParams }> = [];
  let override: { status?: number; json: unknown } | null = null;
  const respond = (path: string, p: URLSearchParams): { status?: number; json: unknown } => {
    if (override) return override;
    const other = opts.other?.(path, p);
    if (other) return other;
    if (path !== 'time_series') return { status: 404, json: { code: 404, message: 'not faked', status: 'error' } };
    const symbol = p.get('symbol')!;
    const interval = p.get('interval')!;
    const size = Number(p.get('outputsize'));
    const refusal = opts.refuse?.[symbol];
    if (refusal) return { json: { code: 401, message: refusal, status: 'error' } };
    const tz = opts.timeZone?.[symbol] ?? 'UTC';
    let labels: string[];
    if (interval === '1day') {
      const end = p.get('end_date') ?? zonedDate(Date.now(), tz);
      labels = Array.from({ length: size }, (_, i) => addDays(end, -(size - 1 - i)));
    } else {
      const I = IMS[interval]!;
      const endMs = p.get('end_date') ? Date.parse(`${p.get('end_date')!.replace(' ', 'T')}Z`) : Date.now();
      const cur = Math.floor(endMs / I) * I;
      labels = Array.from({ length: size }, (_, i) => fmt(cur - (size - 1 - i) * I));
    }
    const values = labels.map((datetime) => ({ datetime, ...(opts.bar?.(symbol, interval, datetime) ?? { open: '100.00', high: '101.00', low: '99.00', close: '100.50' }) }));
    return { json: { meta: { symbol, interval, exchange: 'FAKE', exchange_timezone: tz, type: tz === 'UTC' ? 'Digital Currency' : 'Common Stock' }, values, status: 'ok' } };
  };
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\//, '');
    calls.push({ path, params: u.searchParams });
    const r = respond(path, u.searchParams);
    return { status: r.status ?? 200, headers: { get: () => null }, text: async () => JSON.stringify(r.json) };
  };
  return {
    fetch,
    calls,
    failWith(r: { status?: number; json: unknown } | null) {
      override = r;
    },
    seriesCalls: (symbol: string, interval?: string) => calls.filter((c) => c.path === 'time_series' && c.params.get('symbol') === symbol && (!interval || c.params.get('interval') === interval)),
  };
}

class FakeSocket implements SocketLike {
  sent: unknown[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((data: string) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  raw(text: string) {
    this.onmessage?.(text);
  }
  subscribed(symbols: string[]) {
    this.raw(JSON.stringify({ event: 'subscribe-status', status: 'ok', success: symbols.map((symbol) => ({ symbol, exchange: 'FAKE' })), fails: [] }));
  }
  price(symbol: string, priceText: string, tMs: number) {
    // priceText is written verbatim, as the provider sends a JSON number.
    this.raw(`{"event":"price","symbol":"${symbol}","price":${priceText},"timestamp":${Math.floor(tMs / 1000)}}`);
  }
}
function fakeSockets() {
  const sockets: FakeSocket[] = [];
  const factory: SocketFactory = (url) => {
    const s = new FakeSocket(url);
    sockets.push(s);
    return s;
  };
  return { sockets, factory };
}

function liveConfig(over: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'live', TWELVE_DATA_API_KEY: 'test-key-0123456789', ...over });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// --------------------------------------------------------------------------------------------- credits
describe('credit governor', { timeout: 30_000 }, () => {
  it('within a UTC minute, background keeps 25% back and first loads keep the last credit for live polls; refills at the next minute', () => {
    let t = Date.parse('2026-12-12T12:00:10Z');
    const g = new CreditGovernor(8, 800, () => t);
    let background = 0;
    while (g.take(1, 'background').ok) background++;
    expect(background).toBe(6); // 25% kept back
    expect(g.take(1, 'interactive').ok).toBe(true);
    expect(g.take(1, 'interactive')).toEqual({ ok: false, retryAtMs: Date.parse('2026-12-12T12:01:00Z'), reason: 'minute' }); // the last credit stays for live polls
    expect(g.take(1, 'live').ok).toBe(true);
    expect(g.take(1, 'live')).toEqual({ ok: false, retryAtMs: Date.parse('2026-12-12T12:01:00Z'), reason: 'minute' });
    t = Date.parse('2026-12-12T12:01:00Z');
    // A burst of first loads (one address opening series) can never take the minute's last credit from the live chart.
    let interactive = 0;
    while (g.take(1, 'interactive').ok) interactive++;
    expect(interactive).toBe(7);
    expect(g.take(1, 'live').ok).toBe(true);
    expect(g.counters().perMinute).toMatchObject({ limit: 8, used: 8, remaining: 0, resetsAt: '2026-12-12T12:02:00Z' });
    expect(g.counters().perDay).toMatchObject({ limit: 800, used: 16, remaining: 784 });
    // Background always keeps at least one credit more than interactive (4 a minute: 2 for background, 3 for people).
    const small = new CreditGovernor(4, 0, () => t);
    let bg = 0;
    while (small.take(1, 'background').ok) bg++;
    expect(bg).toBe(2);
    expect(small.take(1, 'interactive').ok).toBe(true);
    expect(small.take(1, 'interactive').ok).toBe(false);
    expect(small.take(1, 'live').ok).toBe(true);
  });

  it("interactive requests have a daily ceiling of half the plan, so first loads never use up the live chart's credits", async () => {
    let t = Date.parse('2026-12-12T09:00:00Z');
    const g = new CreditGovernor(1000, 800, () => t);
    let interactive = 0;
    while (g.take(1, 'interactive').ok) interactive++;
    expect(interactive).toBe(400);
    expect(g.check(1, 'interactive')).toEqual({ ok: false, retryAtMs: Date.parse('2026-12-13T00:00:00Z'), reason: 'interactive_day' });
    // Live work goes on, up to its own reserve (800 - 16), and so does background up to 800 - 80.
    expect(g.check(1, 'background').ok).toBe(true);
    let live = 0;
    while (g.take(1, 'live').ok) live++;
    expect(live).toBe(384);
    // People are told why, in words; nothing is sent upstream.
    const td = fakeTwelveData();
    const client = new TwelveDataClient('test-key-0123456789', g, { fetch: td.fetch });
    await expect(client.get('quote', { symbol: 'BTC/USD' }, 'interactive')).rejects.toMatchObject({
      kind: 'budget',
      retryAtMs: Date.parse('2026-12-13T00:00:00Z'),
      message: "Today's share of Twelve Data credits for loading new data is used (the rest keeps live charts updating); resumes 2026-12-13T00:00:00Z",
    });
    expect(td.calls).toHaveLength(0);
    // A new UTC day starts the share again; a plan without a daily cap has no ceiling.
    t = Date.parse('2026-12-13T00:00:00Z');
    expect(g.take(1, 'interactive').ok).toBe(true);
    const unlimited = new CreditGovernor(100_000, 0, () => t);
    for (let i = 0; i < 2000; i++) expect(unlimited.take(1, 'interactive').ok).toBe(true);
  });

  it('enforces the daily cap and resets it at 00:00 UTC; 0 means no daily cap', () => {
    let t = Date.parse('2026-12-12T23:59:00Z');
    const g = new CreditGovernor(1000, 10, () => t);
    let n = 0;
    while (g.take(1, 'live').ok) n++;
    expect(n).toBe(9);
    expect(g.take(1, 'interactive').ok).toBe(true);
    expect(g.take(1, 'interactive')).toMatchObject({ ok: false, reason: 'day', retryAtMs: Date.parse('2026-12-13T00:00:00Z') });
    t = Date.parse('2026-12-13T00:00:01Z');
    expect(g.take(1, 'live').ok).toBe(true);
    const unlimited = new CreditGovernor(1000, 0, () => t);
    for (let i = 0; i < 900; i++) expect(unlimited.take(1, 'live').ok).toBe(true);
    expect(unlimited.counters().perDay.limit).toBeNull();
  });

  it('after a 429 (HTTP or body code) nothing is sent until the next UTC minute', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T12:00:30Z') });
    const td = fakeTwelveData();
    const client = new TwelveDataClient('test-key-0123456789', new CreditGovernor(100, 0), { fetch: td.fetch });
    td.failWith({ status: 429, json: { code: 429, message: 'You have run out of API credits for the current minute.', status: 'error' } });
    const err = await client.get('quote', { symbol: 'BTC/USD' }, 'interactive').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAtMs: Date.parse('2026-12-12T12:01:00Z') });
    td.failWith(null);
    await expect(client.get('quote', { symbol: 'BTC/USD' }, 'interactive')).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(td.calls).toHaveLength(1); // the second request never left the server
    vi.setSystemTime(Date.parse('2026-12-12T12:01:00Z'));
    td.failWith({ json: { code: 429, message: 'credits', status: 'error' } }); // HTTP 200 carrying code 429
    await expect(client.get('quote', { symbol: 'BTC/USD' }, 'interactive')).rejects.toMatchObject({ kind: 'rate_limited', retryAtMs: Date.parse('2026-12-12T12:02:00Z') });
    expect(td.calls).toHaveLength(2);
    expect(client.governor.counters().providerRateLimited).toBe(2);
  });

  it('never puts the API key in errors', async () => {
    const td = fakeTwelveData();
    const client = new TwelveDataClient('test-key-0123456789', new CreditGovernor(100, 0), { fetch: td.fetch });
    td.failWith({ json: { code: 401, message: 'Invalid key test-key-0123456789 (apikey=test-key-0123456789)', status: 'error' } });
    const err = (await client.get('quote', { symbol: 'X' }, 'interactive').catch((e: unknown) => e)) as UpstreamError;
    expect(err.kind).toBe('forbidden');
    expect(err.message).not.toContain('test-key-0123456789');
    expect(td.calls[0]!.params.get('apikey')).toBe('test-key-0123456789');
  });
});

// --------------------------------------------------------------------------------------------- intervals
describe('intervals and session dates', { timeout: 30_000 }, () => {
  it('daily buckets are exchange-local session dates, never UTC midnight (DST-aware)', () => {
    const b = bucketAt('1day', Date.parse('2026-12-12T03:00:00Z'), { timeZone: 'America/New_York', phaseMs: 0 });
    expect(b.time).toEqual({ kind: 'session_date', date: '2026-12-11' });
    expect(b.id).toBe('d20261211');
    expect(new Date(b.startMs).toISOString()).toBe('2026-12-11T05:00:00.000Z');
    expect(new Date(b.endMs).toISOString()).toBe('2026-12-12T05:00:00.000Z');
    const dst = bucketAt('1day', Date.parse('2026-03-08T12:00:00Z'), { timeZone: 'America/New_York', phaseMs: 0 });
    expect(new Date(dst.startMs).toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(new Date(dst.endMs).toISOString()).toBe('2026-03-09T04:00:00.000Z');
  });

  it('intraday buckets follow the provider grid phase (US stocks start 1h bars at :30)', () => {
    const b = bucketAt('1h', Date.parse('2026-12-11T15:10:00Z'), { timeZone: 'UTC', phaseMs: 30 * 60_000 });
    expect(b.time).toEqual({ kind: 'instant', timestamp: '2026-12-11T14:30:00Z' });
  });
});

// --------------------------------------------------------------------------------------------- registry
describe('market registry: lazy curated series', { timeout: 30_000 }, () => {
  it('creates a curated series on first request and loads 1000 bars ascending in UTC, once', async () => {
    vi.useFakeTimers({ now: T0 });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,AAPL' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    expect(reg.get(key('BTC/USD', '1min'))!.size()).toBe(1000); // default series loads at start
    const k5 = key('BTC/USD', '5min');
    expect(reg.get(k5)).toBeUndefined();
    expect(reg.knows(k5)).toBe(true);
    const buf = await reg.ensure(k5);
    expect(buf!.size()).toBe(1000);
    const calls = td.seriesCalls('BTC/USD', '5min');
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0]!.params)).toMatchObject({ outputsize: '1000', order: 'asc', timezone: 'UTC' });
    await reg.ensure(k5);
    expect(td.seriesCalls('BTC/USD', '5min')).toHaveLength(1);
    const last = buf!.last()!;
    expect(last.time).toEqual({ kind: 'instant', timestamp: '2026-12-12T12:00:00Z' });
    expect(last.quality.phase).toBe('forming'); // the provider's still-open bar stays provisional
    reg.stop();
  });

  it('never creates or fetches anything outside the curated list', async () => {
    vi.useFakeTimers({ now: T0 });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    expect(reg.open('ser_td_TSLA_1min')).toBeUndefined();
    await expect(reg.ensure('ser_td_TSLA_1min')).resolves.toBeUndefined();
    await expect(reg.ensureSeries('TSLA', '1min')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
    await expect(reg.ensureSeries('BTC/USD', '2h')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
    expect(td.calls.some((c) => c.params.get('symbol') === 'TSLA' || c.params.get('interval') === '2h')).toBe(false);
    expect(reg.knows('ser_td_TSLA_1min')).toBe(false);
    reg.stop();
  });

  it('evicts idle series after 10 minutes, but never watched or default series', async () => {
    vi.useFakeTimers({ now: T0 });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const k5 = key('BTC/USD', '5min');
    const k15 = key('BTC/USD', '15min');
    await reg.ensure(k5);
    const b15 = (await reg.ensure(k15))!;
    const unsubscribe = b15.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(reg.get(k5)).toBeDefined();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(reg.get(k5)).toBeUndefined();
    expect(reg.get(k15)).toBe(b15); // watched
    expect(reg.get(key('BTC/USD', '1min'))).toBeDefined(); // default
    unsubscribe();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(reg.get(k15)).toBeUndefined();
    expect(reg.get(key('BTC/USD', '1min'))).toBeDefined();
    expect(reg.knows(k15)).toBe(true); // it can come back on the next request
    reg.stop();
  });

  it('polls watched symbols every TRACE_POLL_SECONDS, the unwatched default series every 10 min, other unwatched symbols never', async () => {
    vi.useFakeTimers({ now: T0 });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,AAPL', TRACE_POLL_SECONDS: '60' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    await reg.ensure(key('AAPL', '5min')); // loaded but unwatched: never polled
    const polls = (symbol: string) => td.seriesCalls(symbol, '1min').filter((c) => Number(c.params.get('outputsize')) < 1000);
    // Nobody watches the default series: polled at start, then at +10 min and +20 min.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(polls('BTC/USD')).toHaveLength(3);
    const buf = reg.get(key('BTC/USD', '1min'))!;
    expect(buf.status.detail).toBe('Polling Twelve Data every 10 min while nobody watches (every 60 s when watched) (This runtime has no WebSocket client)');
    // Watched: every 60 s, continuing from the last poll (no extra fetch when the watcher arrives).
    const unwatch = buf.subscribe(() => {});
    expect(buf.status.detail).toBe('Polling Twelve Data every 60 s (This runtime has no WebSocket client)');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(polls('BTC/USD')).toHaveLength(3 + 5);
    expect(td.seriesCalls('BTC/USD', '1min')).toHaveLength(1 + 3 + 5); // history + polls, no separate backfill
    expect(polls('AAPL')).toHaveLength(0);
    const used = reg.credits();
    expect(used.perMinute.used).toBeLessThanOrEqual(8);
    unwatch();
    reg.stop();
  });
});

describe('market registry: live aggregation', { timeout: 30_000 }, () => {
  async function streamingRegistry(over: Record<string, string> = {}, fake: FakeOptions = {}) {
    vi.useFakeTimers({ now: T0 });
    const td = fakeTwelveData(fake);
    const ws = fakeSockets();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', ...over }), log, { fetch: td.fetch, socketFactory: ws.factory, probe: false });
    await reg.start();
    const socket = ws.sockets[0]!;
    socket.open();
    return { reg, td, socket };
  }

  it('builds higher-interval bars from ticks keeping open, exact highs and lows, and the last close', async () => {
    const { reg, socket } = await streamingRegistry();
    expect(socket.sent[0]).toEqual({ action: 'subscribe', params: { symbols: 'BTC/USD' } });
    expect(socket.url).toContain('apikey=');
    socket.subscribed(['BTC/USD']);
    await vi.advanceTimersByTimeAsync(0);
    const b5 = (await reg.ensure(key('BTC/USD', '5min')))!;
    const t = Date.now();
    for (const [i, p] of ['100.10', '103.70', '98.20', '101.00'].entries()) socket.price('BTC/USD', p, t + 1000 + i * 1000);
    const bar = b5.last()!;
    expect(bar.time).toEqual({ kind: 'instant', timestamp: '2026-12-12T12:00:00Z' });
    expect({ open: bar.open, high: bar.high, low: bar.low, close: bar.close }).toEqual({ open: '100.00', high: '103.70', low: '98.20', close: '101.00' });
    expect(bar.origin).toBe('stream_aggregate');
    expect(bar.quality).toMatchObject({ phase: 'forming', reconciliation: 'pending' });
    // The 1-minute series is built from the same ticks.
    const m1 = reg.get(key('BTC/USD', '1min'))!.last()!;
    expect({ high: m1.high, low: m1.low, close: m1.close }).toEqual({ high: '103.70', low: '98.20', close: '101.00' });
    reg.stop();
  });

  it('ends the bar at its boundary and replaces it with the provider bar (new revision) after reconciliation', async () => {
    const endedLabel = '2026-12-12 12:00:00';
    let reconciled = false;
    const { reg, socket, td } = await streamingRegistry({}, {
      bar: (_s, interval, label) => (reconciled && interval === '5min' && label === endedLabel ? { open: '100.00', high: '104.00', low: '98.00', close: '100.90' } : undefined),
    });
    socket.subscribed(['BTC/USD']);
    await vi.advanceTimersByTimeAsync(0);
    const b5 = (await reg.ensure(key('BTC/USD', '5min')))!;
    const unwatch = b5.subscribe(() => {}); // reconciliation runs for watched series
    socket.price('BTC/USD', '103.70', Date.now() + 1000);
    vi.setSystemTime(Date.parse('2026-12-12T12:05:01Z'));
    socket.price('BTC/USD', '102.00', Date.now());
    const ended = b5.barById('b1797076800')!;
    expect(ended.quality).toMatchObject({ phase: 'interval_ended', reconciliation: 'pending' });
    expect(ended.high).toBe('103.70');
    const before = b5.revision;
    reconciled = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(td.seriesCalls('BTC/USD', '5min').length).toBeGreaterThanOrEqual(2);
    const final = b5.barById('b1797076800')!;
    expect(final).toMatchObject({ origin: 'provider_history', high: '104.00', low: '98.00', close: '100.90' });
    expect(final.quality.reconciliation).toBe('provider_reconciled');
    expect(b5.revision).not.toBe(before);
    expect(b5.atRevision(before)!.find((b) => b.id === 'b1797076800')!.high).toBe('103.70'); // old revision untouched
    unwatch();
    reg.stop();
  });

  it('daily bars are session dates in the exchange time zone, from history and from ticks', async () => {
    const { reg, socket } = await streamingRegistry({ TRACE_LIVE_SYMBOLS: 'BTC/USD,AAPL' }, { timeZone: { AAPL: 'America/New_York' } });
    socket.subscribed(['BTC/USD']);
    const daily = (await reg.ensure(key('AAPL', '1day')))!;
    const bars = daily.current();
    const last = bars[bars.length - 1]!;
    expect(last.time).toEqual({ kind: 'session_date', date: '2026-12-12' });
    expect(last.id).toBe('d20261212');
    expect(last.endAt).toBe('2026-12-13T05:00:00Z');
    expect(last.quality.phase).toBe('forming');
    expect(bars[bars.length - 2]).toMatchObject({ time: { kind: 'session_date', date: '2026-12-11' }, endAt: '2026-12-12T05:00:00Z', quality: { reconciliation: 'provider_reconciled' } });
    expect(bars.every((b) => b.time.kind === 'session_date')).toBe(true);
    expect(daily.identity.exchangeTimezone).toBe('America/New_York');
    const unwatch = daily.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent).toContainEqual({ action: 'subscribe', params: { symbols: 'AAPL' } });
    socket.subscribed(['AAPL']);
    await vi.advanceTimersByTimeAsync(0);
    socket.price('AAPL', '250.50', Date.now());
    expect(daily.last()).toMatchObject({ id: 'd20261212', time: { kind: 'session_date', date: '2026-12-12' }, high: '250.50', close: '250.50', origin: 'stream_aggregate' });
    unwatch();
    reg.stop();
  });

  it('a key the stream refuses falls back to REST polling with an honest status', async () => {
    vi.useFakeTimers({ now: T0 });
    const td = fakeTwelveData();
    const ws = fakeSockets();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_POLL_SECONDS: '120' }), log, { fetch: td.fetch, socketFactory: ws.factory, probe: false });
    await reg.start();
    ws.sockets[0]!.onclose?.(); // handshake refused (never opened), like the demo key
    await vi.advanceTimersByTimeAsync(1500);
    const buf = reg.get(key('BTC/USD', '1min'))!;
    expect(buf.status.transport).toBe('live');
    expect(buf.status.detail).toBe('Polling Twelve Data every 10 min while nobody watches (every 120 s when watched) (The price stream refused this key)');
    expect(td.seriesCalls('BTC/USD', '1min').some((c) => c.params.get('outputsize') === '3')).toBe(true);
    const unwatch = buf.subscribe(() => {});
    expect(buf.status).toMatchObject({ transport: 'live', detail: 'Polling Twelve Data every 120 s (The price stream refused this key)' });
    unwatch();
    reg.stop();
  });
});

// --------------------------------------------------------------------------------------------- stress
describe('stress series', { timeout: 30_000 }, () => {
  it('ticks about 1000 times per second only while watched', async () => {
    vi.useFakeTimers({ now: T0 });
    const reg = new MarketRegistry(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' }), log);
    await reg.start();
    expect(reg.get(STRESS_IDENTITY.seriesKey)).toBeUndefined(); // lazy
    const buf = reg.open(STRESS_IDENTITY.seriesKey)!;
    expect(buf.size()).toBe(1000);
    const idle = buf.revision;
    await vi.advanceTimersByTimeAsync(2000);
    expect(buf.revision).toBe(idle);
    let deltas = 0;
    const unwatch = buf.subscribe((e) => {
      if (e.type === 'delta') deltas++;
    });
    await vi.advanceTimersByTimeAsync(1000);
    // Each tick is its own revision unless the price did not move (then nothing changed).
    expect(deltas).toBeGreaterThan(600);
    expect(deltas).toBeLessThanOrEqual(1020);
    expect(buf.status.detail).toContain('ticks/s');
    unwatch();
    const stopped = buf.revision;
    await vi.advanceTimersByTimeAsync(2000);
    expect(buf.revision).toBe(stopped);
    expect(reg.isCapturable(STRESS_IDENTITY.seriesKey)).toBe(false);
    reg.stop();
  });
});

// --------------------------------------------------------------------------------------------- HTTP + stream
async function session(app: Awaited<ReturnType<typeof buildApp>>['app']) {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken as string };
}

describe('HTTP: instruments, guard, quote, search, usage', { timeout: 30_000 }, () => {
  async function liveApp(fake: FakeOptions) {
    const td = fakeTwelveData(fake);
    vi.stubGlobal('fetch', td.fetch);
    vi.stubGlobal('WebSocket', undefined); // no price stream: REST polling
    const built = await buildApp(liveConfig({ TRACE_FEED_MODE: 'fixture,live', TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD', TRACE_FIXTURE_TICK_MS: '60000' }));
    await built.app.ready();
    return { ...built, td };
  }
  const DEMO_REFUSAL = "**symbol** ETH/USD is not available with the 'demo' API key (test fixture text)";

  it('lists curated symbols per interval with availability, the provider reason, and the synthetic series', async () => {
    const { app, td } = await liveApp({ refuse: { 'ETH/USD': DEMO_REFUSAL } });
    const c = await session(app);
    await vi.waitFor(() => expect(td.seriesCalls('ETH/USD').length).toBe(1)); // background probe with spare credits
    const res = await app.inject({ url: '/api/v1/instruments', headers: { cookie: c.cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.defaultSeriesKey).toBe(key('BTC/USD', '1min'));
    const bySymbol = Object.fromEntries(body.items.map((i: { symbol: string }) => [i.symbol, i]));
    expect(Object.keys(bySymbol)).toEqual(['BTC/USD', 'ETH/USD', 'DEMO/USD', 'DEMO-STRESS/USD']);
    expect(bySymbol['BTC/USD']).toMatchObject({ availability: 'available', kind: 'live', sourceLabel: 'Twelve Data' });
    expect(bySymbol['BTC/USD'].seriesOptions.map((o: { interval: string }) => o.interval)).toEqual(['1min', '5min', '15min', '1h', '1day']);
    expect(bySymbol['ETH/USD']).toMatchObject({ availability: 'unavailable', reason: DEMO_REFUSAL });
    expect(bySymbol['DEMO/USD']).toMatchObject({ kind: 'fixture', sourceLabel: 'Synthetic' });
    expect(bySymbol['DEMO-STRESS/USD']).toMatchObject({ kind: 'stress', name: 'Stress test · synthetic ticks' });
    // Refused symbols are not retried hot: series requests answer from what is known.
    const eth = await app.inject({ url: `/api/v1/series?seriesKey=${key('ETH/USD', '5min')}`, headers: { cookie: c.cookie } });
    expect(eth.statusCode).toBe(503);
    expect(eth.json().error).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', retryable: false });
    expect(eth.json().error.message).toContain(DEMO_REFUSAL);
    expect(td.seriesCalls('ETH/USD')).toHaveLength(1);
    await app.close();
  });

  it('GET /series serves only servable series and creates curated ones lazily', async () => {
    const { app, td } = await liveApp({});
    const c = await session(app);
    expect((await app.inject({ url: '/api/v1/series?seriesKey=ser_td_TSLA_1min', headers: { cookie: c.cookie } })).statusCode).toBe(404);
    const res = await app.inject({ url: `/api/v1/series?seriesKey=${key('BTC/USD', '15min')}&limit=50`, headers: { cookie: c.cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json().bars).toHaveLength(50);
    expect(res.json().coverageReasons).toEqual([]);
    expect(td.calls.some((c2) => c2.params.get('symbol') === 'TSLA')).toBe(false);
    await app.close();
  });

  it('pages into older provider history when scrolling past the oldest bar (5,000-bar cap)', async () => {
    const { app, td } = await liveApp({});
    const c = await session(app);
    const k = key('BTC/USD', '1h');
    const first = await app.inject({ url: `/api/v1/series?seriesKey=${k}&limit=1000`, headers: { cookie: c.cookie } });
    const oldest = first.json().bars[0];
    const older = await app.inject({ url: `/api/v1/series?seriesKey=${k}&limit=500&beforeBarId=${oldest.id}`, headers: { cookie: c.cookie } });
    expect(older.statusCode).toBe(200);
    expect(older.json().bars).toHaveLength(500);
    expect(Date.parse(older.json().bars[499].time.timestamp)).toBeLessThan(Date.parse(oldest.time.timestamp));
    const call = td.seriesCalls('BTC/USD', '1h').at(-1)!;
    expect(call.params.get('end_date')).toBe(fmt(Date.parse(oldest.time.timestamp) - 1000));
    await app.close();
  });

  it('quote, search and usage: cached, decimal strings, synthetic labelled', async () => {
    const { app, td } = await liveApp({
      other: (path, p) => {
        if (path === 'quote' && p.get('symbol') === 'BTC/USD') {
          return { json: { symbol: 'BTC/USD', exchange: 'FAKE', close: '101234.56', high: '102000.10', low: '99500.00', volume: '1234.5', previous_close: '100000.00', change: '1234.56', percent_change: '1.23456', is_market_open: true, last_quote_at: 1797077000, fifty_two_week: { low: '60000.00', high: '120000.00' } } };
        }
        if (path === 'symbol_search') {
          return { json: { data: [{ symbol: 'BTC/USD', instrument_name: 'Bitcoin US Dollar', exchange: 'FAKE', instrument_type: 'Digital Currency', currency: 'USD', access: { global: 'Basic', plan: 'Basic' } }, { symbol: 'TSLA', instrument_name: 'Tesla Inc', exchange: 'NASDAQ', instrument_type: 'Common Stock', currency: 'USD' }], status: 'ok' } };
        }
        if (path === 'api_usage') return { json: { timestamp: '2026-12-12 12:00:30', current_usage: 3, plan_limit: 8, daily_usage: 120, plan_daily_limit: 800, plan_category: 'basic' } };
        return undefined;
      },
    });
    const c = await session(app);
    const get = (url: string) => app.inject({ url, headers: { cookie: c.cookie } });
    const q = (await get(`/api/v1/market/quote?seriesKey=${key('BTC/USD', '5min')}`)).json();
    expect(q).toMatchObject({ symbol: 'BTC/USD', status: 'ok', last: '101234.56', change: '1234.56', percentChange: '1.23456', previousClose: '100000.00', fiftyTwoWeek: { low: '60000.00', high: '120000.00' }, day: { high: '102000.10', low: '99500.00', volume: '1234.5' }, isMarketOpen: true, marketLabel: 'Crypto · 24/7', source: 'twelve_data', synthetic: false, asOf: '2026-12-12T12:03:20Z' });
    await get(`/api/v1/market/quote?seriesKey=${key('BTC/USD', '1min')}`);
    expect(td.calls.filter((x) => x.path === 'quote')).toHaveLength(1); // 15 min cache per symbol
    const synthetic = (await get(`/api/v1/market/quote?seriesKey=${SYNTHETIC_IDENTITY.seriesKey}`)).json();
    expect(synthetic).toMatchObject({ synthetic: true, source: 'synthetic_fixture', marketLabel: 'Synthetic · not market data', fiftyTwoWeek: null, day: null });
    expect((await get('/api/v1/market/quote?seriesKey=ser_td_TSLA_1min')).statusCode).toBe(404);

    const s = (await get('/api/v1/instruments/search?q=btc')).json();
    expect(s.items[0]).toMatchObject({ symbol: 'BTC/USD', streamed: true, seriesKey: key('BTC/USD', '1min') });
    expect(s.items[1]).toMatchObject({ symbol: 'TSLA', streamed: false, seriesKey: null });
    expect(s.note).toContain('curated');
    await get('/api/v1/instruments/search?q=BTC');
    expect(td.calls.filter((x) => x.path === 'symbol_search')).toHaveLength(1); // 10 min cache
    expect((await get('/api/v1/instruments/search?q=%3Cscript%3E')).statusCode).toBe(400);

    // The governor's counters are free and the default; the provider's own figures cost a credit and are opt-in.
    for (const url of ['/api/v1/market/usage?provider=0', '/api/v1/market/usage']) {
      const free = (await get(url)).json();
      expect(free.provider).toBeNull();
      expect(free.governor.perMinute.limit).toBe(8);
    }
    expect(td.calls.filter((x) => x.path === 'api_usage')).toHaveLength(0);
    const u = (await get('/api/v1/market/usage?provider=1')).json();
    expect(u).toMatchObject({ status: 'ok', provider: { currentUsage: 3, planLimit: 8, dailyUsage: 120, planDailyLimit: 800, planCategory: 'basic', asOf: '2026-12-12T12:00:30Z' } });
    expect((await app.inject({ url: '/api/v1/market/usage' })).statusCode).toBe(401);
    await app.close();
  });
});

describe('market info: quote context and market state', { timeout: 30_000 }, () => {
  it("caches a quote 15 min per symbol, a stock exchange's open/closed state only 5 min, and labels from the fresher state", async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-14T14:25:00Z') }); // Monday 09:25 in New York
    let open = false;
    const td = fakeTwelveData({
      other: (path) => {
        if (path === 'quote') return { json: { symbol: 'AAPL', exchange: 'NASDAQ', mic_code: 'XNGS', close: '190.10', previous_close: '189.00', change: '1.10', percent_change: '0.58201', is_market_open: false, fifty_two_week: { low: '150.00', high: '200.00' } } };
        if (path === 'market_state') return { json: [{ name: 'NASDAQ', code: 'XNGS', country: 'United States', is_market_open: open, time_to_open: open ? '00:00:00' : '00:05:00', time_to_close: open ? '06:30:00' : '00:00:00' }] };
        return undefined;
      },
    });
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,AAPL' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const k = key('AAPL', '1min');
    const count = (path: string) => td.calls.filter((c) => c.path === path).length;
    expect(await reg.info.quote(k)).toMatchObject({ status: 'ok', previousClose: '189.00', fiftyTwoWeek: { low: '150.00', high: '200.00' }, isMarketOpen: false, marketLabel: 'NASDAQ closed · opens in 5m' });
    open = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000); // 09:30: the market state is refreshed, the quote is not
    expect(await reg.info.quote(k)).toMatchObject({ previousClose: '189.00', isMarketOpen: true, marketLabel: 'NASDAQ open · closes in 6h 30m' });
    expect(count('quote')).toBe(1);
    expect(count('market_state')).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000); // 15 min after the first quote
    expect(await reg.info.quote(k)).toMatchObject({ isMarketOpen: true });
    expect(count('quote')).toBe(2);
    expect(count('market_state')).toBe(3);
    reg.stop();
  });

  it('a failing market_state is asked for at most once per 5 minutes, and the label falls back to the quote', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-14T14:25:00Z') });
    const td = fakeTwelveData({
      other: (path) => {
        if (path === 'quote') return { json: { symbol: 'AAPL', exchange: 'NASDAQ', mic_code: 'XNGS', close: '190.10', previous_close: '189.00', is_market_open: false } };
        if (path === 'market_state') return { status: 502, json: { code: 502, message: 'bad gateway', status: 'error' } };
        return undefined;
      },
    });
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,AAPL' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const count = (path: string) => td.calls.filter((c) => c.path === path).length;
    // The quote strip reads once a minute for 10 minutes. Before, every read sent (and counted) another market_state.
    for (let m = 0; m < 10; m++) {
      expect(await reg.info.quote(key('AAPL', '1min'))).toMatchObject({ status: 'ok', isMarketOpen: false, marketLabel: 'NASDAQ closed' });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(count('quote')).toBe(1);
    expect(count('market_state')).toBe(2); // at 0 and 5 min
    reg.stop();
  });
});

describe('market registry: first loads and their retries', { timeout: 30_000 }, () => {
  it('needsFirstLoad is true only when opening the series would start a first history load now', async () => {
    vi.useFakeTimers({ now: T0 });
    let failing = true;
    const td = fakeTwelveData({
      refuse: { 'EUR/USD': '**symbol** or **figi** parameter is missing or invalid' },
      other: (path, p) => (path === 'time_series' && failing && p.get('symbol') === 'ETH/USD' ? { status: 500, json: { code: 500, message: 'internal error', status: 'error' } } : undefined),
    });
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD,EUR/USD' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    expect(reg.needsFirstLoad(key('BTC/USD', '1min'))).toBe(false); // loaded
    const k5 = key('BTC/USD', '5min');
    expect(reg.needsFirstLoad(k5)).toBe(true); // not created yet
    const loading = reg.ensure(k5);
    expect(reg.needsFirstLoad(k5)).toBe(false); // in flight: people opening it now share that load
    await loading;
    expect(reg.needsFirstLoad(k5)).toBe(false); // loaded
    // A failed first load: not before its retry is due, then again.
    const eth = key('ETH/USD', '5min');
    await reg.ensure(eth);
    expect(reg.get(eth)!.size()).toBe(0);
    expect(reg.needsFirstLoad(eth)).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reg.needsFirstLoad(eth)).toBe(true);
    // A symbol the provider refuses is answered from what is known (nothing is fetched), for every interval.
    await reg.ensure(key('EUR/USD', '5min'));
    expect(reg.availabilityOf(key('EUR/USD', '1h')).state).toBe('unavailable');
    expect(reg.needsFirstLoad(key('EUR/USD', '5min'))).toBe(false);
    expect(reg.needsFirstLoad(key('EUR/USD', '1h'))).toBe(false);
    // Not curated, or not Twelve Data: never.
    expect(reg.needsFirstLoad('ser_td_TSLA_1min')).toBe(false);
    failing = false;
    reg.stop();
  });

  it("a watched series' failed first load is retried as a first load (interactive), not as live work", async () => {
    vi.useFakeTimers({ now: T0 });
    let failing = true;
    const td = fakeTwelveData({
      other: (path, p) => (path === 'time_series' && failing && p.get('symbol') === 'ETH/USD' ? { status: 500, json: { code: 500, message: 'internal error', status: 'error' } } : undefined),
    });
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD', TRACE_TD_CREDITS_PER_MIN: '1000', TRACE_TD_CREDITS_PER_DAY: '800', TRACE_POLL_SECONDS: '120' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const k = key('ETH/USD', '5min');
    const buf = reg.open(k)!;
    const unwatch = buf.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(10);
    expect(buf.size()).toBe(0);
    expect(td.seriesCalls('ETH/USD', '5min')).toHaveLength(1);
    // People have used their daily share (400 of 800) for loading new data.
    for (;;) if (!reg.governor.take(1, 'interactive').ok) break;
    expect(reg.governor.check(1, 'interactive')).toMatchObject({ ok: false, reason: 'interactive_day' });
    failing = false;
    // The retry is due after 30 s. As a first load it stays within people's share, so it is refused without a request
    // and says why; it does not go through as live work.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(td.seriesCalls('ETH/USD', '5min')).toHaveLength(1);
    expect(buf.size()).toBe(0);
    expect(buf.status).toMatchObject({ transport: 'degraded', detail: expect.stringMatching(/^Today's share of Twelve Data credits for loading new data is used/) });
    // Live work is still admitted (the share only limits loading new data).
    expect(reg.governor.check(1, 'live')).toEqual({ ok: true });
    unwatch();
    reg.stop();
  });
});

describe('stream: stress series through /api/v1/stream', { timeout: 30_000 }, () => {
  it('coalesces ~1000 ticks/s into at most one delta per frame without losing a high or a low; capture is refused', async () => {
    vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' }));
    const { app, market } = built;
    await app.ready();
    const c = await session(app);
    const ws = await app.injectWS('/api/v1/stream', { headers: { cookie: c.cookie, origin: ORIGIN } });
    const msgs: Array<{ seq: number; type: string; seriesKey: string | null; baseRevision: string | null; nextRevision: string | null; payload: { bars?: Bar[]; upserts?: Bar[] } }> = [];
    ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
    const subscribedAt = Date.now();
    ws.send(JSON.stringify({ protocolVersion: 1, requestId: 'req_1', type: 'subscribe', payload: { seriesKeys: [STRESS_IDENTITY.seriesKey] } }));
    await vi.waitFor(() => expect(msgs.some((m) => m.type === 'series.snapshot')).toBe(true));
    const start = msgs.length;
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(msgs.length).toBeGreaterThan(start)); // (waitFor also advances fake time)
    const elapsed = Date.now() - subscribedAt;

    const deltas = msgs.filter((m) => m.type === 'bars.delta');
    const upsertCount = deltas.reduce((n, d) => n + (d.payload.upserts?.length ?? 0), 0);
    expect(elapsed).toBeGreaterThanOrEqual(1000);
    expect(deltas.length).toBeGreaterThan(30);
    expect(deltas.length).toBeLessThanOrEqual(Math.ceil(elapsed / 16) + 1); // at most one per 16 ms frame, not ~1000/s
    expect(upsertCount).toBeLessThan(deltas.length * 3); // each merged delta carries only the bars it touched
    expect(msgs.every((m, i) => i === 0 || m.seq === msgs[i - 1]!.seq + 1)).toBe(true);

    // Rebuild the client view from the snapshot and the chained deltas; it must equal the server's revision exactly.
    const snap = msgs.find((m) => m.type === 'series.snapshot')!;
    const view = new Map(snap.payload.bars!.map((b) => [b.id, b]));
    let rev = snap.nextRevision;
    for (const d of deltas) {
      expect(d.baseRevision).toBe(rev);
      for (const b of d.payload.upserts!) view.set(b.id, b);
      rev = d.nextRevision;
    }
    const server = market.get(STRESS_IDENTITY.seriesKey)!.atRevision(rev!);
    expect(server).toBeDefined();
    for (const b of server!.slice(-5)) expect(view.get(b.id)).toEqual(b);

    // Stress data never becomes a snapshot.
    const h = { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN };
    const inv = await app.inject({ method: 'POST', url: '/api/v1/investigations', headers: h, payload: { title: 'Stress', view: emptyView(STRESS_IDENTITY.seriesKey) } });
    expect(inv.statusCode).toBe(201);
    const bars = market.get(STRESS_IDENTITY.seriesKey)!.current();
    const range = { fromBarId: bars[bars.length - 50]!.id, toBarId: bars[bars.length - 2]!.id };
    const cap = await app.inject({
      method: 'POST',
      url: `/api/v1/investigations/${inv.json().investigation.id}/snapshots`,
      headers: h,
      payload: { expectedViewRevision: 0, seriesKey: STRESS_IDENTITY.seriesKey, requestedDataRevision: market.get(STRESS_IDENTITY.seriesKey)!.revision, allowNewerRevision: true, context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null }, policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' }, cutoffAt: null },
    });
    expect(cap.statusCode).toBe(422);
    expect(cap.json().error).toMatchObject({ code: 'UNSUPPORTED_OPERATION', message: "Stress-test data can't be captured." });
    ws.terminate();
    await app.close();
  });
});
