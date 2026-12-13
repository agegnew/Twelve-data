import { emptyView, type Bar, type Snapshot } from '@trace/contracts';
import DecimalBase from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { CreditGovernor } from '../src/market/creditGovernor.ts';
import { SeriesBuffer } from '../src/market/seriesBuffer.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import { cachedVerifications, verifySnapshot, type VerifyRequest } from '../src/verify.ts';

// Integration tests through app.inject: a loaded machine (parallel suites) can exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const Dx = DecimalBase.clone({ precision: 40, rounding: DecimalBase.ROUND_HALF_EVEN, toExpNeg: -60, toExpPos: 60 });
const ORIGIN = 'http://localhost:5173';
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const T0 = Date.parse('2026-12-12T08:00:00Z');

const TD_IDENTITY = {
  seriesKey: 'ser_td_TEST-USD_1min',
  provider: 'twelve_data',
  symbol: 'TEST/USD',
  venue: null,
  assetType: 'digital_currency',
  currency: 'USD',
  exchangeTimezone: 'UTC',
  interval: '1min',
  sessionPolicy: 'provider_default',
  adjustment: 'provider_default',
  priceBasis: 'provider_ohlc',
};

/** Deterministic reconciled one-minute bars with 2-decimal prices. */
function makeBars(n: number): Bar[] {
  const out: Bar[] = [];
  let price = new Dx('100.00');
  for (let i = 0; i < n; i++) {
    const open = price;
    const step = new Dx(((i * 37) % 11) - 5).div(10); // -0.5 .. +0.5
    const close = open.plus(step);
    const high = DecimalBase.max(open, close).plus('0.25');
    const low = DecimalBase.min(open, close).minus('0.25');
    const start = T0 + i * 60_000;
    out.push({
      id: `b${start / 1000}`,
      time: { kind: 'instant', timestamp: new Date(start).toISOString().replace('.000Z', 'Z') },
      endAt: new Date(start + 60_000).toISOString().replace('.000Z', 'Z'),
      open: open.toFixed(2),
      high: high.toFixed(2),
      low: low.toFixed(2),
      close: close.toFixed(2),
      volume: null,
      volumeMeaning: 'unavailable',
      origin: 'provider_history',
      quality: { phase: 'interval_ended', observedCoverage: 'unknown', reconciliation: 'provider_reconciled', reasons: [] },
    });
    price = close;
  }
  return out;
}

const tdTime = (b: Bar) => (b.time.kind === 'instant' ? b.time.timestamp.replace('T', ' ').replace('Z', '') : b.time.date);

/** Independent SMA at 5 dp the way Twelve Data formats it (trailing zeros kept), OHLC padded to 5 dp. */
function tdSmaRows(bars: Bar[], period: number) {
  return bars.map((b, i) => {
    const row: Record<string, string> = { datetime: tdTime(b), open: new Dx(b.open).toFixed(5), high: new Dx(b.high).toFixed(5), low: new Dx(b.low).toFixed(5), close: new Dx(b.close).toFixed(5) };
    if (i >= period - 1) {
      let sum = new Dx(0);
      for (let k = i - period + 1; k <= i; k++) sum = sum.plus(bars[k]!.close);
      row.sma = sum.div(period).toDecimalPlaces(5, DecimalBase.ROUND_HALF_EVEN).toFixed(5);
    }
    return row;
  });
}

function snapshotOf(bars: Bar[], id = 'snp_test_1'): Snapshot {
  return {
    id,
    investigationId: 'inv_test',
    viewRevision: 0,
    series: TD_IDENTITY,
    dataRevision: 'drv_test_1',
    engineVersion: 'trace-engine-0.1.0',
    capturedAt: '2026-12-12T10:00:00Z',
    cutoffAt: null,
    context: { visibleRange: null, selectedRange: null, searchRange: null, warmupRange: null },
    policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
    contentHash: 'a'.repeat(64),
    barCount: bars.length,
  };
}

function mockFetch(body: unknown, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL) => {
    calls.push(String(input));
    return new Response(text, { status, headers: { 'content-type': 'application/json' } });
  });
  return { fn, calls, text };
}

const SMA20: VerifyRequest = { indicator: 'sma', period: 20 };
/** A generous budget so the comparison tests are not about credits. */
const governor = () => new CreditGovernor(1000, 0);

describe('verifySnapshot (comparison logic)', () => {
  it('verifies an exact match at Twelve Data precision and never sends or reveals the key outside the request', async () => {
    const bars = makeBars(120);
    const values = tdSmaRows(bars, 20);
    const m = mockFetch({ meta: { symbol: 'TEST/USD' }, values, status: 'ok' });
    const r = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'secret-test-key', { governor: governor(), fetch: m.fn });
    expect(r.status).toBe('verified');
    expect(r.compared).toBe(101);
    expect(r.exactAtTheirPrecision).toBe(101);
    expect(r.withinHalfPercent).toBe(101);
    expect(r.skippedNoData).toBe(19);
    expect(r.inputMismatches).toBe(0);
    expect(r.decimalPlaces).toBe(5);
    expect(r.trailingExact).toBe(101);
    expect(r.responseSha256).toBe(sha256(m.text));
    expect(r.message).toContain('101 of 101 points equal at 5 dp');

    const sent = new URL(m.calls[0]!);
    expect(sent.pathname).toBe('/sma');
    expect(Object.fromEntries(sent.searchParams)).toMatchObject({
      symbol: 'TEST/USD',
      interval: '1min',
      time_period: '20',
      series_type: 'close',
      outputsize: '121',
      order: 'asc',
      timezone: 'UTC',
      include_ohlc: 'true',
      end_date: '2026-12-12 10:00:00',
      apikey: 'secret-test-key',
    });
    expect(r.requestUrlWithoutKey).not.toContain('apikey');
    expect(JSON.stringify(r)).not.toContain('secret-test-key');
  });

  it('excludes bars whose OHLC differs and reports value differences honestly', async () => {
    const bars = makeBars(60);
    const values = tdSmaRows(bars, 20);
    values[30]!.close = '999.00000'; // their input differs: excluded, counted, never passed
    values[40]!.sma = new Dx(values[40]!.sma!).plus('0.01').toFixed(5); // their output differs
    const m = mockFetch({ values, status: 'ok' });
    const r = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: governor(), fetch: m.fn });
    expect(r.inputMismatches).toBe(1);
    expect(r.compared).toBe(40);
    expect(r.exactAtTheirPrecision).toBe(39);
    expect(r.status).toBe('differences');
    expect(r.trailingExact).toBe(19);
    expect(new Dx(r.maxAbsDiff!).gte('0.005')).toBe(true);
    expect(new Dx(r.maxAbsDiff!).lte('0.015')).toBe(true);
    expect(r.message).toContain('1 bar excluded');
  });

  it('compares a value with stripped trailing digits at the field\'s usual precision, not leniently', async () => {
    const bars = makeBars(60);
    const values = tdSmaRows(bars, 20);
    const i = values.findIndex((v) => v.sma !== undefined && !new Dx(v.sma).eq(new Dx(v.sma).toDecimalPlaces(1)));
    // "100.1" would equal ours rounded to its own 1 dp; at the usual 5 dp it does not.
    values[i]!.sma = new Dx(values[i]!.sma!).toDecimalPlaces(1, DecimalBase.ROUND_HALF_EVEN).toString();
    const r = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: governor(), fetch: mockFetch({ values, status: 'ok' }).fn });
    expect(r.decimalPlaces).toBe(5);
    expect(r.compared).toBe(41);
    expect(r.exactAtTheirPrecision).toBe(40);
    expect(r.status).toBe('differences');
  });

  it('is never verified when nothing could be compared', async () => {
    const bars = makeBars(40);
    const values = tdSmaRows(bars, 20).map((v) => ({ ...v, open: '1.00000' }));
    const r = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: governor(), fetch: mockFetch({ values, status: 'ok' }).fn });
    expect(r.compared).toBe(0);
    expect(r.status).toBe('unavailable');
    expect(r.inputMismatches).toBe(40);
  });

  it('turns provider errors and network failures into unavailable, with the key scrubbed', async () => {
    const bars = makeBars(30);
    const err = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'leaky-key-123', {
      governor: governor(),
      fetch: mockFetch({ status: 'error', code: 401, message: 'Invalid key leaky-key-123 for apikey=leaky-key-123' }).fn,
    });
    expect(err.status).toBe('unavailable');
    expect(err.message).toContain('Twelve Data:');
    expect(JSON.stringify(err)).not.toContain('leaky-key-123');

    const limited = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: governor(), fetch: mockFetch({ status: 'error', code: 429, message: 'credits' }).fn });
    expect(limited.status).toBe('unavailable');
    expect(limited.message).toMatch(/rate limit/);

    const down = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', {
      governor: governor(),
      fetch: async () => {
        throw new Error('getaddrinfo ENOTFOUND api.twelvedata.com');
      },
    });
    expect(down).toMatchObject({ status: 'unavailable', responseSha256: null });
    const html = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: governor(), fetch: mockFetch('<html>bad gateway</html>', 502).fn });
    expect(html.status).toBe('unavailable');
    expect(html.message).toContain('HTTP 502');
  });

  it('spends credits only through the server governor at background priority, never the live feed’s reserve', async () => {
    const bars = makeBars(40);
    // The free plan: 8 credits per minute. Checks may only use what the governor grants background work.
    // A fixed clock: on the real one a run that crosses a UTC minute boundary gets a fresh minute and more checks pass.
    const fixedNow = () => Date.UTC(2026, 11, 13, 9, 30, 15);
    const g = new CreditGovernor(8, 0, fixedNow);
    const m = mockFetch({ values: tdSmaRows(bars, 20), status: 'ok' });
    const results: string[] = [];
    for (let i = 0; i < 8; i++) results.push((await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: g, fetch: m.fn })).status);
    const spent = results.filter((s) => s === 'verified').length;
    expect(spent).toBeGreaterThan(0);
    expect(results.slice(spent).every((s) => s === 'unavailable')).toBe(true);
    // Every refused check sent nothing, and the minute still has credits for live polls and first history loads.
    expect(m.fn).toHaveBeenCalledTimes(spent);
    expect(spent).toBeLessThan(8 - 1);
    expect(g.check(1, 'live').ok).toBe(true);
    expect(g.check(1, 'interactive').ok).toBe(true);
    const refused = await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: g, fetch: m.fn });
    expect(refused.message).toMatch(/credits per minute/);
    // A 1-credit plan leaves nothing for optional checks at all.
    const tiny = new CreditGovernor(1, 0, fixedNow);
    expect((await verifySnapshot(snapshotOf(bars), bars, SMA20, 'k', { governor: tiny, fetch: m.fn })).status).toBe('unavailable');
    expect(tiny.check(1, 'live').ok).toBe(true);
  });

  it('compares all three Bollinger bands and passes sd and ma_type', async () => {
    const bars = makeBars(50);
    const N = 20;
    const values = bars.map((b, i) => {
      const row: Record<string, string> = { datetime: tdTime(b), open: b.open, high: b.high, low: b.low, close: b.close };
      if (i >= N - 1) {
        const w = bars.slice(i - N + 1, i + 1).map((x) => new Dx(x.close));
        const mid = w.reduce((a, v) => a.plus(v), new Dx(0)).div(N);
        const sd = w.reduce((a, v) => a.plus(v.minus(mid).pow(2)), new Dx(0)).div(N).sqrt();
        const r5 = (d: DecimalBase) => d.toDecimalPlaces(5, DecimalBase.ROUND_HALF_EVEN).toFixed(5);
        row.upper_band = r5(mid.plus(sd.times(2)));
        row.middle_band = r5(mid);
        row.lower_band = r5(mid.minus(sd.times(2)));
      }
      return row;
    });
    const m = mockFetch({ values, status: 'ok' });
    const r = await verifySnapshot(snapshotOf(bars), bars, { indicator: 'bbands', period: N, k: '2' }, 'k', { governor: governor(), fetch: m.fn });
    expect(r.status).toBe('verified');
    expect(r.compared).toBe(31);
    expect(new URL(m.calls[0]!).searchParams.get('sd')).toBe('2');
    expect(new URL(m.calls[0]!).searchParams.get('ma_type')).toBe('SMA');
  });
});

describe('POST /api/v1/snapshots/:id/verify', () => {
  let app: FastifyInstance;
  let market: MarketRegistry;

  beforeAll(async () => {
    const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' }));
    app = built.app;
    market = built.market;
    await app.ready();
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await app.close();
  }, 30_000);

  async function client() {
    const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
    return { cookie: String(res.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': res.json().csrfToken as string, origin: ORIGIN };
  }
  async function snapshotFor(h: Record<string, string>, seriesKey: string) {
    const inv = (await app.inject({ method: 'POST', url: '/api/v1/investigations', headers: h, payload: { title: 'Verify', view: emptyView(seriesKey) } })).json().investigation as { id: string };
    const buf = market.get(seriesKey)!;
    const bars = buf.current();
    const range = { fromBarId: bars[Math.max(0, bars.length - 100)]!.id, toBarId: bars[bars.length - 1]!.id };
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/investigations/${inv.id}/snapshots`,
      headers: h,
      payload: { expectedViewRevision: 0, seriesKey, requestedDataRevision: buf.revision, allowNewerRevision: true, context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null }, policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' }, cutoffAt: null },
    });
    expect(res.statusCode).toBe(201);
    return res.json().snapshot as Snapshot;
  }

  it('refuses synthetic series, foreign snapshots, missing CSRF and bad bodies', async () => {
    const h = await client();
    const snap = await snapshotFor(h, SYNTHETIC_IDENTITY.seriesKey);
    const synthetic = await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/verify`, headers: h, payload: SMA20 });
    expect(synthetic.statusCode).toBe(422);
    expect(synthetic.json().error.code).toBe('UNSUPPORTED_OPERATION');
    const other = await client();
    expect((await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/verify`, headers: other, payload: SMA20 })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/verify`, headers: { cookie: h.cookie, origin: ORIGIN }, payload: SMA20 })).statusCode).toBe(403);
    for (const bad of [{ indicator: 'rsi', period: 200 }, { indicator: 'sma', period: 20, k: '2' }, { indicator: 'macd', period: 12 }, { indicator: 'sma', period: 1 }]) {
      const res = await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/verify`, headers: h, payload: bad });
      expect(res.statusCode).toBe(400);
    }
  });

  it('verifies a Twelve Data snapshot once and serves the cached result afterwards', async (ctx) => {
    // Register an already-loaded Twelve Data series without network access. The registry has no public way to add a
    // series (by design), so this test reaches into its maps; spec kind 'fixture' keeps live-feed code paths out.
    const buf = new SeriesBuffer({ ...TD_IDENTITY });
    buf.replaceAll(makeBars(150));
    const registry = market as unknown as {
      buffers?: Map<string, SeriesBuffer>;
      specs?: Map<string, { kind: string; seriesKey: string; symbol: string; interval: string; isDefault: boolean }>;
    };
    registry.buffers?.set(buf.seriesKey, buf);
    registry.specs?.set(buf.seriesKey, { kind: 'fixture', seriesKey: buf.seriesKey, symbol: TD_IDENTITY.symbol, interval: TD_IDENTITY.interval, isDefault: false });
    if (market.get(buf.seriesKey) !== buf || !market.knows(buf.seriesKey)) ctx.skip(); // internals changed: the unit tests above still cover the logic

    const h = await client();
    const snap = await snapshotFor(h, buf.seriesKey);
    const m = mockFetch({ values: tdSmaRows(makeBars(150), 20), status: 'ok' });
    vi.stubGlobal('fetch', m.fn);
    const first = await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/verify`, headers: h, payload: SMA20 });
    expect(first.statusCode).toBe(200);
    // SMA20 is computed inside the 100 snapshot bars, so the first 19 have no value of ours.
    expect(first.json()).toMatchObject({ status: 'verified', cached: false, compared: 81, skippedNoData: 19, snapshotId: snap.id, endpoint: '/sma' });
    const second = await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/verify`, headers: h, payload: SMA20 });
    expect(second.json()).toMatchObject({ status: 'verified', cached: true });
    expect(m.fn).toHaveBeenCalledTimes(1);
    expect(cachedVerifications(snap.id)).toHaveLength(1);
  });

  /** A fresh app with an already-loaded Twelve Data series (registered through the registry's maps, as above). */
  async function tdApp(env: Record<string, string> = {}) {
    const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000', ...env }));
    await built.app.ready();
    const buf = new SeriesBuffer({ ...TD_IDENTITY });
    buf.replaceAll(makeBars(150));
    const registry = built.market as unknown as { buffers?: Map<string, SeriesBuffer>; specs?: Map<string, unknown> };
    registry.buffers?.set(buf.seriesKey, buf);
    registry.specs?.set(buf.seriesKey, { kind: 'fixture', seriesKey: buf.seriesKey, symbol: TD_IDENTITY.symbol, interval: TD_IDENTITY.interval, isDefault: false });
    const ok = built.market.get(buf.seriesKey) === buf && built.market.knows(buf.seriesKey);
    /** A new session at `ip` with its own snapshot of the Twelve Data series. */
    const client = async (ip: string) => {
      const res = await built.app.inject({ method: 'POST', url: '/api/v1/session', remoteAddress: ip, headers: { origin: ORIGIN } });
      const h = { cookie: String(res.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': res.json().csrfToken as string, origin: ORIGIN };
      const inv = (await built.app.inject({ method: 'POST', url: '/api/v1/investigations', remoteAddress: ip, headers: h, payload: { title: 'Verify', view: emptyView(buf.seriesKey) } })).json().investigation as { id: string };
      const bars = buf.current();
      const range = { fromBarId: bars[50]!.id, toBarId: bars[149]!.id };
      const snap = await built.app.inject({
        method: 'POST',
        url: `/api/v1/investigations/${inv.id}/snapshots`,
        remoteAddress: ip,
        headers: h,
        payload: { expectedViewRevision: 0, seriesKey: buf.seriesKey, requestedDataRevision: buf.revision, allowNewerRevision: true, context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null }, policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' }, cutoffAt: null },
      });
      const id = (snap.json().snapshot as Snapshot).id;
      const verify = (body: VerifyRequest) => built.app.inject({ method: 'POST', url: `/api/v1/snapshots/${id}/verify`, remoteAddress: ip, headers: h, payload: body });
      return { verify };
    };
    return { built, ok, client };
  }

  it('caps uncached checks server-wide per minute, across sessions and addresses, and still serves cached results', async (ctx) => {
    const { built, ok, client } = await tdApp();
    try {
      if (!ok) ctx.skip();
      const m = mockFetch({ values: tdSmaRows(makeBars(150), 20), status: 'ok' });
      vi.stubGlobal('fetch', m.fn);
      const a = await client('203.0.113.1');
      const b = await client('203.0.113.2');
      const c = await client('203.0.113.3');
      // Four uncached checks (each would spend a credit) are allowed per minute on the whole server, two per address...
      for (const p of [20, 21]) expect((await a.verify({ indicator: 'sma', period: p })).statusCode).toBe(200);
      for (const p of [20, 21]) expect((await b.verify({ indicator: 'sma', period: p })).statusCode).toBe(200);
      // ...the fifth is refused whatever the session and address, without calling Twelve Data.
      const refused = await c.verify({ indicator: 'sma', period: 23 });
      expect(refused.statusCode).toBe(429);
      expect(refused.json().error.code).toBe('RATE_LIMITED');
      expect(refused.json().error.message).toContain('per minute on this server');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(m.fn).toHaveBeenCalledTimes(4);
      // Completed checks stay available to everyone who can read the snapshot.
      expect((await a.verify({ indicator: 'sma', period: 20 })).json()).toMatchObject({ cached: true });
    } finally {
      vi.unstubAllGlobals();
      await built.app.close();
    }
  }, 30_000);

  it('one address gets at most 2 uncached checks per minute, however many sessions it opens', async (ctx) => {
    const { built, ok, client } = await tdApp();
    try {
      if (!ok) ctx.skip();
      const m = mockFetch({ values: tdSmaRows(makeBars(150), 20), status: 'ok' });
      vi.stubGlobal('fetch', m.fn);
      const first = await client('203.0.113.9');
      const second = await client('203.0.113.9');
      expect((await first.verify({ indicator: 'sma', period: 20 })).statusCode).toBe(200);
      expect((await second.verify({ indicator: 'sma', period: 20 })).statusCode).toBe(200);
      const refused = await second.verify({ indicator: 'sma', period: 21 });
      expect(refused.statusCode).toBe(429);
      expect(refused.json().error.message).toContain('per minute per address');
      expect(m.fn).toHaveBeenCalledTimes(2);
      // Another address still has the server's other two.
      expect((await (await client('198.51.100.9')).verify({ indicator: 'sma', period: 20 })).statusCode).toBe(200);
    } finally {
      vi.unstubAllGlobals();
      await built.app.close();
    }
  }, 30_000);

  it('a check the credit governor holds back spends nothing and is not counted against any budget', async (ctx) => {
    // A 1-credit-per-minute plan: the governor keeps its whole minute for the live feed, so every optional check is
    // refused before a request goes out.
    const { built, ok, client } = await tdApp({ TRACE_TD_CREDITS_PER_MIN: '1' });
    try {
      if (!ok) ctx.skip();
      const m = mockFetch({ values: tdSmaRows(makeBars(150), 20), status: 'ok' });
      vi.stubGlobal('fetch', m.fn);
      const a = await client('203.0.113.20');
      // Far more attempts than the address (2/min) and server (4/min) budgets allow: none of them is a 429.
      for (let i = 0; i < 6; i++) {
        const res = await a.verify({ indicator: 'sma', period: 20 + i });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ status: 'unavailable', cached: false });
      }
      expect(m.fn).not.toHaveBeenCalled();
      expect(built.market.governor.counters()).toMatchObject({ perMinute: { used: 0 }, perDay: { used: 0 } });
    } finally {
      vi.unstubAllGlobals();
      await built.app.close();
    }
  }, 30_000);
});
