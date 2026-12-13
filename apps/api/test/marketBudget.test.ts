// Twelve Data credit budget over a whole UTC day: pacing, the slow cadence of an unwatched default series, the
// stream-retry poll, the provider's daily exhaustion, persistence across restarts, and ended provider rows.
// Fake Twelve Data (fetch + WebSocket) and a fake clock; no network. Provider payloads are hand-written fixtures.
import { type Bar } from '@trace/contracts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { LATEST_SCHEMA_VERSION, migrate, openDatabase } from '../src/db.ts';
import { CreditGovernor, type CreditStore } from '../src/market/creditGovernor.ts';
import { openCreditStore } from '../src/market/creditStore.ts';
import { FETCHED_BEFORE_END } from '../src/market/liveSeries.ts';
import { MarketRegistry } from '../src/market/registry.ts';
import { barStartMs } from '../src/market/seriesBuffer.ts';
import { type FetchLike, TwelveDataClient, UpstreamError } from '../src/market/tdClient.ts';
import type { SocketFactory, SocketLike } from '../src/market/tdSocket.ts';
import { twelveDataSeriesKey as key } from '../src/market/twelveDataFeed.ts';

const log = { info: () => {}, warn: () => {} };
const IMS: Record<string, number> = { '1min': 60_000, '5min': 300_000, '15min': 900_000, '1h': 3_600_000 };
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const DAILY_429 = 'You have run out of API credits for the day. 801 API credits were used, with the current limit being 800. Wait for the next day or consider switching to a higher tier plan.';

afterEach(() => {
  vi.useRealTimers();
});

/** time_series for any symbol (bars end at the fake clock), quote for any symbol; records every call with its time. */
function fakeTwelveData() {
  const calls: Array<{ path: string; params: URLSearchParams; at: number }> = [];
  let override: { status?: number; json: unknown } | null = null;
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\//, '');
    const p = u.searchParams;
    calls.push({ path, params: p, at: Date.now() });
    let r: { status?: number; json: unknown };
    if (override) r = override;
    else if (path === 'time_series') {
      const I = IMS[p.get('interval')!]!;
      const size = Number(p.get('outputsize'));
      const cur = Math.floor(Date.now() / I) * I;
      const values = Array.from({ length: size }, (_, i) => ({ datetime: fmt(cur - (size - 1 - i) * I), open: '100.00', high: '101.00', low: '99.00', close: '100.50' }));
      r = { json: { meta: { symbol: p.get('symbol'), interval: p.get('interval'), exchange: 'FAKE', exchange_timezone: 'UTC', type: 'Digital Currency' }, values, status: 'ok' } };
    } else if (path === 'quote') r = { json: { symbol: p.get('symbol'), exchange: 'FAKE', close: '100.50', previous_close: '100.00', change: '0.50', percent_change: '0.5', is_market_open: true } };
    else r = { status: 404, json: { code: 404, message: 'not faked', status: 'error' } };
    return { status: r.status ?? 200, headers: { get: () => null }, text: async () => JSON.stringify(r.json) };
  };
  const polls = (symbol = 'BTC/USD') => calls.filter((c) => c.path === 'time_series' && c.params.get('symbol') === symbol && c.params.get('interval') === '1min' && Number(c.params.get('outputsize')) < 1000);
  return { fetch, calls, polls, failWith: (r: { status?: number; json: unknown } | null) => (override = r) };
}

/** A price stream that refuses the key at the handshake (closes without opening), unless `hold` keeps it pending. */
function refusingSockets(opts: { holdMs?: number } = {}) {
  const created: number[] = [];
  const factory: SocketFactory = () => {
    const s: SocketLike = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null };
    created.push(Date.now());
    if (opts.holdMs) setTimeout(() => s.onclose?.(), opts.holdMs);
    else queueMicrotask(() => s.onclose?.());
    return s;
  };
  return { factory, created };
}

function liveConfig(over: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'live', TWELVE_DATA_API_KEY: 'test-key-0123456789', ...over });
}

/** Records every status the buffer takes (without subscribing, which would count as a watcher). */
function recordStatuses(buf: { setStatus: (p: object) => void; status: { transport: string; detail: string | null } }) {
  const seen: Array<{ at: number; transport: string; detail: string | null }> = [];
  const orig = buf.setStatus.bind(buf);
  buf.setStatus = (patch: object) => {
    orig(patch);
    const last = seen[seen.length - 1];
    if (!last || last.transport !== buf.status.transport || last.detail !== buf.status.detail) seen.push({ at: Date.now(), transport: buf.status.transport, detail: buf.status.detail });
  };
  return seen;
}

const gaps = (times: number[]) => times.slice(1).map((t, i) => t - times[i]!);

// --------------------------------------------------------------------------------------------- governor
describe('credit governor: pacing, daily exhaustion, persistence', { timeout: 30_000 }, () => {
  it('paces recurring live work so the rest of the day fits the live allowance (hand-computed)', () => {
    // 12:00 UTC: 12 h left. Allowance = 800 - live reserve 16 - margin ceil(80 * 0.5) = 40 - used 300 = 444.
    const t = Date.parse('2026-12-12T12:00:00Z');
    const g = new CreditGovernor(1000, 800, () => t);
    for (let i = 0; i < 300; i++) g.take(1, 'live');
    // One poll every 120 s for 12 h = 360 credits <= 444: no stretching.
    expect(g.paceFactor(1 / 120_000)).toBe(1);
    // One poll every 60 s for 12 h = 720 credits > 444: stretch by 720 / 444.
    expect(g.paceFactor(1 / 60_000)).toBeCloseTo(720 / 444, 12);
    // Nothing recurring, or no daily cap: never stretched.
    expect(g.paceFactor(0)).toBe(1);
    expect(new CreditGovernor(1000, 0, () => t).paceFactor(1)).toBe(1);
    // The unclamped ratio says how much room is left: 360 / 444.
    expect(g.paceRatio(1 / 120_000)).toBeCloseTo(360 / 444, 12);
    expect(g.paceRatio(0)).toBe(0);
    // Allowance used up (300 + 444): live work waits for the next UTC day.
    for (let i = 0; i < 444; i++) g.take(1, 'live');
    expect(g.paceFactor(1 / 120_000)).toBe(Number.POSITIVE_INFINITY);
    expect(g.msToDayEnd()).toBe(12 * 3_600_000);
  });

  it("a 429 saying the day's credits are used up blocks until the next UTC midnight, with an honest reason", async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T14:20:05Z') });
    const td = fakeTwelveData();
    const client = new TwelveDataClient('test-key-0123456789', new CreditGovernor(8, 800), { fetch: td.fetch });
    td.failWith({ status: 429, json: { code: 429, message: DAILY_429, status: 'error' } });
    const err = (await client.get('time_series', {}, 'live').catch((e: unknown) => e)) as UpstreamError;
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ kind: 'rate_limited', retryAtMs: Date.parse('2026-12-13T00:00:00Z'), providerCode: 429 });
    expect(err.message).toBe("Twelve Data says this key's credits for today are used up; resumes 2026-12-13T00:00:00Z");
    td.failWith(null);
    vi.setSystemTime(Date.parse('2026-12-12T18:00:00Z')); // hours later: still nothing is sent
    await expect(client.get('quote', {}, 'interactive')).rejects.toMatchObject({ kind: 'rate_limited', message: "Twelve Data says this key's credits for today are used up; resumes 2026-12-13T00:00:00Z" });
    expect(td.calls).toHaveLength(1);
    expect(client.governor.counters()).toMatchObject({ blockedUntil: '2026-12-13T00:00:00Z', perDay: { used: 800, remaining: 0 } });
    vi.setSystemTime(Date.parse('2026-12-13T00:00:00Z'));
    await expect(client.get('quote', { symbol: 'BTC/USD' }, 'interactive')).resolves.toBeTruthy();
    expect(client.governor.counters()).toMatchObject({ blockedUntil: null, perDay: { used: 1 } });
    // A per-minute 429 still waits only for the next minute.
    td.failWith({ status: 429, json: { code: 429, message: 'You have run out of API credits for the current minute. 9 API credits were used, with the current limit being 8.', status: 'error' } });
    await expect(client.get('quote', {}, 'interactive')).rejects.toMatchObject({ retryAtMs: Date.parse('2026-12-13T00:01:00Z'), message: 'Twelve Data rate limit reached; waiting until 2026-12-13T00:01:00Z' });
  });

  it("only Twelve Data's own daily wording blocks until midnight; any other 429 waits for the next minute", async () => {
    const t0 = Date.parse('2026-12-12T14:20:05Z');
    vi.useFakeTimers({ now: t0 });
    const td = fakeTwelveData();
    const rows = new Map<string, { used: number; blockedUntilMs: number }>();
    const g = new CreditGovernor(8, 800);
    g.attachStore({ load: (d) => rows.get(d) ?? null, save: (d, used, blockedUntilMs) => void rows.set(d, { used, blockedUntilMs }) });
    const client = new TwelveDataClient('test-key-0123456789', g, { fetch: td.fetch });
    const messages = ['Too many requests per day-trading window; upgrade for more daily credits.', 'Rate limit for today reached for this endpoint.', 'Too Many Requests'];
    for (const [i, message] of messages.entries()) {
      vi.setSystemTime(t0 + i * 120_000);
      const nextMinute = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
      td.failWith({ status: 429, json: { code: 429, message, status: 'error' } });
      const err = (await client.get('quote', { symbol: 'BTC/USD' }, 'interactive').catch((e: unknown) => e)) as UpstreamError;
      expect(err).toMatchObject({ kind: 'rate_limited', retryAtMs: nextMinute, message: `Twelve Data rate limit reached; waiting until ${new Date(nextMinute).toISOString().slice(0, 19)}Z` });
      expect(g.counters().blockedUntil).toBe(`${new Date(nextMinute).toISOString().slice(0, 19)}Z`);
      expect(rows.get('2026-12-12')?.blockedUntilMs ?? 0).toBe(0); // nothing persisted that would outlive a restart
      td.failWith(null);
      vi.setSystemTime(nextMinute);
      await expect(client.get('quote', { symbol: 'BTC/USD' }, 'interactive')).resolves.toBeTruthy();
    }
    expect(g.counters()).toMatchObject({ blockedUntil: null, providerRateLimited: 3 });
  });

  it("restores today's spend and a provider daily block after a restart, and starts a new day at zero", () => {
    const rows = new Map<string, { used: number; blockedUntilMs: number }>();
    const store: CreditStore = { load: (d) => rows.get(d) ?? null, save: (d, used, blockedUntilMs) => void rows.set(d, { used, blockedUntilMs }) };
    let t = Date.parse('2026-12-12T14:00:00Z');
    const first = new CreditGovernor(1000, 800, () => t);
    first.attachStore(store);
    for (let i = 0; i < 700; i++) first.take(1, 'live');
    expect(rows.get('2026-12-12')).toEqual({ used: 700, blockedUntilMs: 0 });
    // Redeploy: the new process continues from 700, so only 800 - 700 remain (16 kept back from live work).
    const second = new CreditGovernor(1000, 800, () => t);
    second.attachStore(store);
    expect(second.counters().perDay).toMatchObject({ used: 700, remaining: 100 });
    let live = 0;
    while (second.take(1, 'live').ok) live++;
    expect(live).toBe(84);
    second.noteDailyExhausted();
    const third = new CreditGovernor(1000, 800, () => t);
    third.attachStore(store);
    expect(third.check(1, 'interactive')).toEqual({ ok: false, retryAtMs: Date.parse('2026-12-13T00:00:00Z'), reason: 'provider_day' });
    // The provider's own daily count never lowers ours, and raises it when higher.
    t = Date.parse('2026-12-13T00:00:05Z');
    const fourth = new CreditGovernor(1000, 800, () => t);
    fourth.attachStore(store);
    expect(fourth.counters().perDay.used).toBe(0);
    expect(fourth.check(1, 'live')).toEqual({ ok: true });
    fourth.noteProviderDailyUsage(42, '2026-12-13');
    fourth.noteProviderDailyUsage(7, '2026-12-13');
    fourth.noteProviderDailyUsage(500, '2026-12-12'); // another day: ignored
    expect(fourth.counters().perDay.used).toBe(42);
  });

  it('migration 3 records the spend in SQLite; a restarted registry continues from it', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T09:00:00Z') });
    const db = openDatabase(':memory:');
    migrate(db);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(3); // 4 added the phone tables
    const td = fakeTwelveData();
    const cfg = liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD' });
    const a = new MarketRegistry(cfg, log, { fetch: td.fetch, socketFactory: null, probe: false, db });
    await a.start(); // history load + first poll
    await a.ensure(key('BTC/USD', '5min'));
    const spent = a.credits().perDay.used;
    expect(spent).toBe(3);
    a.stop();
    expect(db.prepare('SELECT provider, utc_day, used FROM provider_credit_days').all()).toEqual([{ provider: 'twelve_data', utc_day: '2026-12-12', used: 3 }]);
    const b = new MarketRegistry(cfg, log, { fetch: td.fetch, socketFactory: null, probe: false, db });
    expect(b.credits().perDay.used).toBe(3);
    b.stop();
    db.close();
  });

  it('without a handed-in connection the registry keeps the record in the database file itself', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T09:00:00Z') });
    const dir = mkdtempSync(join(tmpdir(), 'trace-credits-'));
    try {
      const path = join(dir, 'trace.sqlite');
      const db = openDatabase(path);
      migrate(db);
      const cfg = liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_DATABASE_PATH: path });
      const td = fakeTwelveData();
      const a = new MarketRegistry(cfg, log, { fetch: td.fetch, socketFactory: null, probe: false });
      await a.start();
      expect(a.credits().perDay.used).toBe(2);
      a.stop();
      const b = new MarketRegistry(cfg, log, { fetch: td.fetch, socketFactory: null, probe: false });
      expect(b.credits().perDay.used).toBe(2);
      b.stop();
      db.close();
      // A database without the table (migrations not applied) means memory only, never a crash.
      const bare = join(dir, 'bare.sqlite');
      openDatabase(bare).close();
      expect(openCreditStore(bare, log)).toBeNull();
      expect(openCreditStore(':memory:', log)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --------------------------------------------------------------------------------------------- stream retry
describe('price stream retry for a refused key', { timeout: 30_000 }, () => {
  it('keeps polling on the same cadence while a retry handshake is in flight (no extra poll, no connecting flicker)', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T10:00:00Z') });
    const td = fakeTwelveData();
    const ws = refusingSockets({ holdMs: 10_000 }); // each handshake hangs 10 s, then is refused
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_POLL_SECONDS: '120' }), log, { fetch: td.fetch, socketFactory: ws.factory, probe: false });
    await reg.start();
    const buf = reg.get(key('BTC/USD', '1min'))!;
    const unwatch = buf.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(15_000); // first handshake refused
    const statuses = recordStatuses(buf as never);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(ws.created.length).toBeGreaterThanOrEqual(4); // retried every 15 min
    const times = td.polls().map((c) => c.at);
    const watchedGaps = gaps(times).slice(1);
    expect(watchedGaps.length).toBeGreaterThanOrEqual(29);
    expect(new Set(watchedGaps)).toEqual(new Set([120_000]));
    expect(statuses.every((s) => s.transport === 'live')).toBe(true);
    unwatch();
    reg.stop();
  });

  it('never retries the stream for the demo key', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T10:00:00Z') });
    const td = fakeTwelveData();
    const ws = refusingSockets();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TWELVE_DATA_API_KEY: 'demo' }), log, { fetch: td.fetch, socketFactory: ws.factory, probe: false });
    await reg.start();
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(ws.created).toHaveLength(1);
    expect(reg.get(key('BTC/USD', '1min'))!.status.detail).toContain('The demo key cannot open the price stream');
    reg.stop();
  });
});

// --------------------------------------------------------------------------------------------- forming rows
describe('provider rows fetched while their interval was open', { timeout: 30_000 }, () => {
  it('are labelled ended (still pending) once the interval has passed, in a new revision; an unwatched series says it is not updated', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T12:02:30Z') });
    const td = fakeTwelveData();
    // ETH/USD is not the default symbol: nobody watches it, so nothing fetches it after the first load.
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const b5 = (await reg.ensure(key('ETH/USD', '5min')))!;
    const open = b5.last()!;
    expect(open).toMatchObject({ id: 'b1797076800', origin: 'provider_history', quality: { phase: 'forming', reconciliation: 'pending', reasons: ['PROVIDER_FORMING_BAR'] } });
    const before = b5.revision;
    await vi.advanceTimersByTimeAsync(2 * 60_000); // 12:04:30: the 12:00-12:05 interval is still open
    expect(b5.last()!.quality.phase).toBe('forming');
    await vi.advanceTimersByTimeAsync(33_000); // 12:05:03: ended 3 s ago (2 s grace)
    const ended = b5.last()!;
    expect(ended).toMatchObject({ id: open.id, origin: 'provider_history', open: '100.00', high: '101.00', low: '99.00', close: '100.50', endAt: '2026-12-12T12:05:00Z' });
    expect(ended.quality).toEqual({ phase: 'interval_ended', observedCoverage: 'unknown', reconciliation: 'pending', reasons: [FETCHED_BEFORE_END] });
    expect(b5.atRevision(before)!.at(-1)!.quality.phase).toBe('forming'); // the old revision is untouched
    expect(b5.status).toMatchObject({ transport: 'closed', detail: 'Not watched, so not updated: Twelve Data updates resume when someone opens this series' });
    expect(td.calls.filter((c) => c.params.get('interval') === '5min')).toHaveLength(1); // labelling costs nothing
    reg.stop();
  });

  it('a polled 1-minute row is ended between polls and replaced by the provider bar at the next poll', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T12:02:30Z') });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_POLL_SECONDS: '120' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const buf = reg.get(key('BTC/USD', '1min'))!;
    const unwatch = buf.subscribe(() => {});
    expect(buf.last()).toMatchObject({ time: { kind: 'instant', timestamp: '2026-12-12T12:02:00Z' }, quality: { phase: 'forming' } });
    await vi.advanceTimersByTimeAsync(35_000); // 12:03:05
    expect(buf.barById('b1797076920')!.quality).toMatchObject({ phase: 'interval_ended', reconciliation: 'pending', reasons: [FETCHED_BEFORE_END] });
    await vi.advanceTimersByTimeAsync(90_000); // 12:04:35: polled at 12:04:30
    expect(buf.barById('b1797076920')!.quality).toMatchObject({ phase: 'interval_ended', reconciliation: 'provider_reconciled' });
    unwatch();
    reg.stop();
  });
});

// --------------------------------------------------------------------------------------------- long holds
describe('catching up after a hold longer than 1,000 minutes', { timeout: 30_000 }, () => {
  it('reloads the 1-minute history and backfills the other intervals instead of leaving a silent hole', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-12T05:58:30Z') });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_POLL_SECONDS: '120' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start();
    const b1 = reg.get(key('BTC/USD', '1min'))!;
    const b5 = (await reg.ensure(key('BTC/USD', '5min')))!;
    const unwatch = [b1.subscribe(() => {}), b5.subscribe(() => {})];
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    // Another tool on the key used the day's credits: Twelve Data refuses until 00:00 UTC, 18 h away.
    td.failWith({ status: 429, json: { code: 429, message: DAILY_429, status: 'error' } });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    td.failWith(null);
    expect(reg.credits().blockedUntil).toBe('2026-12-13T00:00:00Z');
    const lastBefore = barStartMs(b1.last()!);
    expect(lastBefore).toBeLessThan(Date.parse('2026-12-12T06:05:00Z'));
    // Nothing can be sent before midnight, so skip ahead (timers keep their relative schedule) and let the feed resume.
    vi.setSystemTime(Date.parse('2026-12-12T23:59:50Z'));
    const callsBefore = td.calls.length;
    await vi.advanceTimersByTimeAsync(40_000); // 00:00:30
    const after = td.calls.slice(callsBefore).filter((c) => c.path === 'time_series');
    // The first poll after the hold would need 1,082 minutes: it reloads 1,000 bars of 1-minute history instead of
    // appending a capped window after a hole, and the 5-minute series fetches its own provider bars from its last bar.
    expect(after.some((c) => c.params.get('interval') === '1min' && c.params.get('outputsize') === '1000')).toBe(true);
    expect(after.some((c) => c.params.get('interval') === '5min' && Number(c.params.get('outputsize')) >= 216)).toBe(true);
    for (const [buffer, step] of [
      [b1, 60_000],
      [b5, 300_000],
    ] as const) {
      const starts = buffer.current().map((b) => barStartMs(b));
      expect(gaps(starts).filter((g) => g !== step)).toEqual([]); // no hole anywhere
      expect(Date.now() - starts.at(-1)!).toBeLessThanOrEqual(2 * step);
    }
    expect(b1.status.transport).toBe('live');
    expect(after.every((c) => c.at >= Date.parse('2026-12-13T00:00:00Z'))).toBe(true); // nothing before midnight
    for (const u of unwatch) u();
    reg.stop();
  });
});

// --------------------------------------------------------------------------------------------- full UTC days
describe('a full UTC day on an 800/day key without the price stream', { timeout: 30_000 }, () => {
  const DAY0 = Date.parse('2026-12-13T00:00:00Z');
  /**
   * The day simulations run the registry's upkeep every 10 s instead of every second: a tenth of the work. Every
   * cadence they assert (polls, paced steps, the watcher's minute grid) is a whole multiple of 10 s from a start on the
   * same grid, so polls land on the same instants as with 1 s upkeep; 1 s resolution is asserted elsewhere.
   */
  const SIM_MAINTENANCE_MS = 10_000;

  it('a watcher from 00:00 UTC: the paced cadence settles instead of flipping between neighbouring steps', { timeout: 120_000 }, async () => {
    vi.useFakeTimers({ now: DAY0 + 1000 });
    const td = fakeTwelveData();
    const ws = refusingSockets();
    const reg = new MarketRegistry(liveConfig({ TRACE_POLL_SECONDS: '120', TRACE_TD_CREDITS_PER_MIN: '8', TRACE_TD_CREDITS_PER_DAY: '800' }), log, { fetch: td.fetch, socketFactory: ws.factory, maintenanceMs: SIM_MAINTENANCE_MS });
    await reg.start();
    const buf = reg.get(reg.defaultSeriesKey()!)!;
    const statuses = recordStatuses(buf as never);
    const unwatch = buf.subscribe(() => {});
    for (let m = 0; m < 1439; m++) {
      await reg.info.quote(reg.defaultSeriesKey()!); // the browser's quote strip, every 60 s
      await vi.advanceTimersByTimeAsync(60_000);
    }
    const polls = td.polls().map((x) => x.at);
    // 720 polls at 120 s do not fit 800 - 16 - 80 from 00:00, so the chart starts at 130 s. Each poll and the
    // shrinking margin nudge the factor around the 120/130 s boundary; without hysteresis the status flipped 192 times
    // in this day (each flip a frame to every watcher). Now it changes only when the budget really moved.
    expect(statuses[0]!.detail).toMatch(/^Polling Twelve Data every 130 s, slowed to fit today's Twelve Data credit budget/);
    expect(statuses.length).toBeLessThanOrEqual(4);
    expect(statuses.every((s) => s.transport === 'live')).toBe(true);
    expect(Math.max(...gaps(polls))).toBeLessThanOrEqual(130_000);
    expect(reg.credits().perDay.used).toBeLessThanOrEqual(800 - 16); // still within the live allowance
    unwatch();
    reg.stop();
  });

  it('one watcher 08:00-16:00 UTC: the default chart is never denied, paused or degraded, and stays fresh', { timeout: 120_000 }, async () => {
    vi.useFakeTimers({ now: DAY0 + 1000 });
    const td = fakeTwelveData();
    const ws = refusingSockets();
    // Deploy defaults: the curated list (availability probes on), poll 120 s, 8/min and 800/day.
    const reg = new MarketRegistry(liveConfig({ TRACE_FEED_MODE: 'live', TRACE_POLL_SECONDS: '120', TRACE_TD_CREDITS_PER_MIN: '8', TRACE_TD_CREDITS_PER_DAY: '800' }), log, { fetch: td.fetch, socketFactory: ws.factory, maintenanceMs: SIM_MAINTENANCE_MS });
    await reg.start();
    const k = reg.defaultSeriesKey()!;
    expect(k).toBe(key('BTC/USD', '1min'));
    const buf = reg.get(k)!;
    const statuses = recordStatuses(buf as never);
    let unwatch: (() => void) | null = null;
    let stalest = 0;
    for (let m = 0; m < 1439; m++) {
      // Ends at 23:59:01, inside the same UTC day.
      if (m === 8 * 60) unwatch = buf.subscribe(() => {});
      if (m === 16 * 60) {
        unwatch!();
        unwatch = null;
      }
      if (unwatch) {
        // The browser: quote strip every 60 s, status bar usage (free counters) every 120 s.
        await reg.info.quote(k);
        if (m % 2 === 0) await reg.info.usage(false);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      if (unwatch && m >= 8 * 60 + 2) stalest = Math.max(stalest, Date.now() - barStartMs(buf.last() as Bar));
    }
    const c = reg.credits();
    const polls = td.polls().map((x) => x.at);
    const at = (h: number, min = 0) => DAY0 + h * 3_600_000 + min * 60_000 + 1000;
    const between = (from: number, to: number) => polls.filter((t) => t >= from && t <= to);

    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.filter((s) => s.transport !== 'live')).toEqual([]);
    expect(statuses.filter((s) => /credit|budget|paused/i.test(s.detail ?? ''))).toEqual([]);
    expect(c.deniedLocally).toBe(0);
    expect(c.providerRateLimited).toBe(0);
    // Watched: one poll every 120 s exactly, the newest bar at most one poll interval plus its own minute old.
    expect(new Set(gaps(between(at(8), at(16))))).toEqual(new Set([120_000]));
    expect(stalest).toBeLessThanOrEqual(180_000);
    // Unwatched: every 10 minutes.
    expect(new Set(gaps(between(at(0), at(8))))).toEqual(new Set([600_000]));
    expect(new Set(gaps(between(at(16), at(23, 59))))).toEqual(new Set([600_000]));
    // Hand count: polls 49 (00:00-08:00) + 240 (08:02-16:00) + 47 (16:10-23:50) = 336; quotes every 15 min while
    // watched = 32; history 1 + availability probes of the 6 other curated symbols = 7. 336 + 32 + 7 = 375.
    expect(polls).toHaveLength(336);
    expect(td.calls.filter((x) => x.path === 'quote')).toHaveLength(32);
    expect(td.calls.filter((x) => x.path === 'api_usage')).toHaveLength(0);
    expect(c.perDay.used).toBe(375);
    expect(ws.created.length).toBeGreaterThanOrEqual(90); // the stream was retried every 15 min all day
    reg.stop();
  });

  it('a configured cadence the budget cannot sustain is slowed to fit, so polling lasts the whole day', { timeout: 120_000 }, async () => {
    vi.useFakeTimers({ now: DAY0 + 1000 });
    const td = fakeTwelveData();
    // Every 60 s all day would be 1,440 credits against 800.
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_POLL_SECONDS: '60', TRACE_TD_CREDITS_PER_DAY: '800' }), log, { fetch: td.fetch, socketFactory: null, probe: false, maintenanceMs: SIM_MAINTENANCE_MS });
    await reg.start();
    const buf = reg.get(key('BTC/USD', '1min'))!;
    const statuses = recordStatuses(buf as never);
    const unwatch = buf.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(86_400_000 - 2000);
    const c = reg.credits();
    const polls = td.polls().map((x) => x.at);
    expect(c.deniedLocally).toBe(0);
    expect(c.perDay.used).toBeLessThanOrEqual(800 - 16); // the live reserve is never touched
    expect(c.perDay.used).toBeGreaterThanOrEqual(700); // and the budget is used, not hoarded
    expect(Math.max(...gaps(polls))).toBeLessThanOrEqual(150_000);
    expect(polls.at(-1)!).toBeGreaterThan(DAY0 + 86_400_000 - 5 * 60_000);
    // 00:00:01: 1,440 projected against 800 - 16 - 80 - 2 = 702 -> x2.05 -> 123 s, shown rounded up to 130 s.
    expect(statuses[0]!.detail).toBe("Polling Twelve Data every 130 s, slowed to fit today's Twelve Data credit budget (This runtime has no WebSocket client)");
    // The allowance is spent down to the live reserve by the end of the day: at most the last minutes say so.
    for (const s of statuses.filter((x) => x.transport !== 'live')) {
      expect(s.at).toBeGreaterThanOrEqual(DAY0 + 86_400_000 - 5 * 60_000);
      expect(s.detail).toBe("Polling paused to stay within today's Twelve Data credit budget; resumes by 2026-12-14T00:00:00Z");
    }
    unwatch();
    reg.stop();
  });

  it('when the allowance is used (people here, other tools on the key), polling pauses with an honest status, resumes paced as the day runs out, and at 00:00 UTC', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-13T18:00:00Z') });
    const td = fakeTwelveData();
    const reg = new MarketRegistry(liveConfig({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_POLL_SECONDS: '120', TRACE_TD_CREDITS_PER_MIN: '1000' }), log, { fetch: td.fetch, socketFactory: null, probe: false });
    await reg.start(); // history + first poll: 2 credits
    const buf = reg.get(key('BTC/USD', '1min'))!;
    const unwatch = buf.subscribe(() => {});
    // People take their daily share (400, the first history load included), and Twelve Data's own count for the key
    // says 772 were used today (other tools share it). Live may use 800 - 16 (reserve) - 772 = 12 minus the margin kept
    // for people, ceil(80 * time left / 24 h): 20 at 18:00, so nothing; it drops to 11 at 20:42 (3 h 18 min left).
    expect(reg.governor.take(399, 'interactive').ok).toBe(true);
    expect(reg.governor.take(1, 'interactive')).toMatchObject({ ok: false, reason: 'interactive_day' });
    reg.governor.noteProviderDailyUsage(772, '2026-12-13');
    expect(reg.credits().perDay.used).toBe(772);
    await vi.advanceTimersByTimeAsync(1000);
    expect(buf.status).toMatchObject({ transport: 'degraded', detail: "Polling paused to stay within today's Twelve Data credit budget; resumes by 2026-12-14T00:00:00Z" });
    const paused = td.polls().length;
    await vi.advanceTimersByTimeAsync(Date.parse('2026-12-13T20:41:59Z') - Date.now());
    expect(td.polls()).toHaveLength(paused);
    await vi.advanceTimersByTimeAsync(Date.parse('2026-12-13T23:59:59Z') - Date.now());
    const resumed = td.polls().slice(paused);
    expect(resumed.length).toBeGreaterThanOrEqual(1);
    expect(resumed[0]!.at).toBeGreaterThanOrEqual(Date.parse('2026-12-13T20:42:00Z'));
    expect(reg.credits().perDay.used).toBeLessThanOrEqual(784); // live work never touched the reserve
    await vi.advanceTimersByTimeAsync(32_000); // 00:00:31 the next day
    // A new day: every 120 s for 24 h would be 720 credits against 800 - 16 - 80 - 0 = 704, so x1.023 -> 130 s, adopted
    // at once (yesterday's slower cadence is not carried over).
    expect(buf.status).toMatchObject({ transport: 'live', detail: "Polling Twelve Data every 130 s, slowed to fit today's Twelve Data credit budget (This runtime has no WebSocket client)" });
    const midnight = Date.parse('2026-12-14T00:00:00Z');
    const lastOfDay = td.polls().filter((p) => p.at < midnight).at(-1)!.at;
    await vi.advanceTimersByTimeAsync(Math.max(0, lastOfDay + 130_000 - Date.now()) + 1000);
    expect(td.polls().find((p) => p.at >= midnight)!.at).toBe(Math.max(midnight, lastOfDay + 130_000));
    expect(reg.credits().perDay.used).toBe(1);
    unwatch();
    reg.stop();
  });
});
