// /api/v1/stream protection against request amplification: resync / repeated subscribe coalescing and pacing, the
// inbound message budget, stalled sockets, and the Twelve Data credit budget for first loads. Fake clock, in-process
// WebSocket (injectWS); synthetic data, or a hand-written fake Twelve Data (no network).
import type { Bar } from '@trace/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import { twelveDataSeriesKey } from '../src/market/twelveDataFeed.ts';
import { SERIES_CREDIT_LIMITS } from '../src/routes.ts';

const ORIGIN = 'http://localhost:5173';
const T0 = Date.parse('2026-12-12T12:02:30Z');
const KEY = SYNTHETIC_IDENTITY.seriesKey;

type Msg = { seq: number; type: string; seriesKey: string | null; baseRevision: string | null; nextRevision: string | null; payload: { bars?: Bar[]; upserts?: Bar[]; code?: string; requestId?: string | null; message?: string } };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * time_series for any symbol and interval (bars end at the fake clock; daily rows are session dates); records
 * "SYMBOL interval" per call. `hold` can keep a response pending; `maxBars` caps the rows returned.
 */
function fakeTwelveDataFetch(fetched: string[], opts: { hold?: (symbol: string, interval: string) => Promise<void> | undefined; maxBars?: number } = {}) {
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const IMS: Record<string, number> = { '1min': 60_000, '5min': 300_000, '15min': 900_000, '1h': 3_600_000, '1day': 86_400_000 };
  return async (url: string) => {
    const p = new URL(url).searchParams;
    const symbol = p.get('symbol') ?? '';
    const interval = p.get('interval') ?? '1min';
    fetched.push(`${symbol} ${interval}`);
    await opts.hold?.(symbol, interval);
    const size = Math.min(Number(p.get('outputsize') ?? 1), opts.maxBars ?? Number.POSITIVE_INFINITY);
    const I = IMS[interval] ?? 60_000;
    const cur = Math.floor(Date.now() / I) * I;
    const label = (ms: number) => (interval === '1day' ? fmt(ms).slice(0, 10) : fmt(ms));
    const values = Array.from({ length: size }, (_, i) => ({ datetime: label(cur - (size - 1 - i) * I), open: '1.0', high: '1.0', low: '1.0', close: '1.0' }));
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ meta: { symbol }, values, status: 'ok' }) };
  };
}

/** An app in live mode on a fake Twelve Data (fake clock, no price WebSocket), with a helper to open sessions' streams. */
async function liveStreamApp(env: Record<string, string>, fetchOpts: Parameters<typeof fakeTwelveDataFetch>[1] = {}) {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const fetched: string[] = [];
  vi.stubGlobal('WebSocket', undefined);
  vi.stubGlobal('fetch', fakeTwelveDataFetch(fetched, fetchOpts));
  const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'live', TWELVE_DATA_API_KEY: 'test-key-0123456789', TRACE_TD_CREDITS_PER_MIN: '1000', ...env }));
  await built.app.ready();
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  /** A new session (same address) with its own stream connection. */
  const connect = async () => {
    const res = await built.app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const ws = await built.app.injectWS('/api/v1/stream', { headers: { cookie, origin: ORIGIN } });
    const msgs: Array<Msg & { bytes: number }> = [];
    let closeCode: number | null = null;
    ws.on('message', (d: Buffer) => msgs.push({ ...JSON.parse(d.toString()), bytes: d.length }));
    ws.on('close', (code: number) => {
      closeCode = code;
    });
    let n = 0;
    const send = (type: string, seriesKeys: string[]) => {
      n += 1;
      const requestId = `req_c${n}`;
      ws.send(JSON.stringify({ protocolVersion: 1, requestId, type, payload: { seriesKeys } }));
      return requestId;
    };
    return { ws, msgs, send, closeCode: () => closeCode, snapshots: () => msgs.filter((m) => m.type === 'series.snapshot'), errors: () => msgs.filter((m) => m.type === 'error') };
  };
  const server = (i: number) => [...(built.app as unknown as { websocketServer: { clients: Set<WebSocket> } }).websocketServer.clients][i]!;
  return { ...built, fetched, settle, connect, server };
}

async function streamApp() {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000', TRACE_STRESS_TICKS_PER_SEC: '0' }));
  await built.app.ready();
  const res = await built.app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  const ws = await built.app.injectWS('/api/v1/stream', { headers: { cookie, origin: ORIGIN } });
  const msgs: Msg[] = [];
  let closeCode: number | null = null;
  ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
  ws.on('close', (code: number) => {
    closeCode = code;
  });
  const server = [...(built.app as unknown as { websocketServer: { clients: Set<WebSocket> } }).websocketServer.clients][0]!;
  let buffered = 0;
  Object.defineProperty(server, 'bufferedAmount', { configurable: true, get: () => buffered });
  const frame = (type: string, seriesKeys: string[], n = 1) => JSON.stringify({ protocolVersion: 1, requestId: `req_t${n}`, type, payload: { seriesKeys } });
  return {
    ...built,
    ws,
    msgs,
    server,
    frame,
    closeCode: () => closeCode,
    setBuffered: (n: number) => {
      buffered = n;
    },
    snapshots: () => msgs.filter((m) => m.type === 'series.snapshot'),
    /** Lets the in-process streams deliver what is in flight (no fake time passes). */
    settle: async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    },
  };
}

describe('stream: requests cannot amplify snapshots', { timeout: 30_000 }, () => {
  it('any number of resyncs while the socket has not drained costs one snapshot, sent once it drains', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    expect(t.snapshots()).toHaveLength(1);
    const barsPerSnapshot = t.snapshots()[0]!.payload.bars!.length;
    expect(barsPerSnapshot).toBeGreaterThan(100);

    t.setBuffered(300 * 1024); // above LOW_WATER (256 KB): the client is not reading
    for (let i = 0; i < 30; i++) t.ws.send(t.frame('resync', [KEY], i));
    await t.settle();
    await vi.advanceTimersByTimeAsync(2000);
    await t.settle();
    expect(t.snapshots()).toHaveLength(1); // nothing queued for a socket that is not draining

    t.setBuffered(0);
    await vi.advanceTimersByTimeAsync(300); // the drain check runs every 250 ms
    await t.settle();
    expect(t.snapshots()).toHaveLength(2); // 30 requests, one snapshot
    expect(t.closeCode()).toBeNull();
    // Sequence numbers stay contiguous and the new snapshot is the series' current revision.
    expect(t.msgs.every((m, i) => i === 0 || m.seq === t.msgs[i - 1]!.seq + 1)).toBe(true);
    expect(t.snapshots()[1]!.nextRevision).toBe(t.market.get(KEY)!.revision);
    t.ws.terminate();
    await t.app.close();
  });

  it('a burst of resyncs on a healthy socket costs one snapshot, sent at the next one-second slot', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    const firstAt = Date.now();
    for (let i = 0; i < 30; i++) t.ws.send(t.frame(i % 2 ? 'resync' : 'subscribe', [KEY], i));
    await t.settle();
    await vi.advanceTimersByTimeAsync(900);
    await t.settle();
    expect(t.snapshots()).toHaveLength(1); // the initial snapshot only: the next slot is a second after it
    await vi.advanceTimersByTimeAsync(200);
    await t.settle();
    expect(t.snapshots()).toHaveLength(2); // 30 requests, one snapshot
    expect(Date.now() - firstAt).toBeGreaterThanOrEqual(1000);
    expect(t.snapshots()[1]!.nextRevision).toBe(t.market.get(KEY)!.revision);
    expect(t.msgs.every((m, i) => i === 0 || m.seq === t.msgs[i - 1]!.seq + 1)).toBe(true);
    t.ws.terminate();
    await t.app.close();
  });

  it('a client that keeps reading cannot get more than one snapshot per second per series, however it asks', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    // 10 s at 10 requests per second (within the inbound budget): resyncs, repeated subscribes, and unsubscribe then
    // subscribe again. Before, every one of them cost a ~1,500-bar snapshot at the next 16 ms frame.
    const kinds = ['resync', 'subscribe', 'unsubscribe', 'subscribe'] as const;
    for (let i = 0; i < 100; i++) {
      t.ws.send(t.frame(kinds[i % kinds.length]!, [KEY], i));
      await t.settle();
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(1100);
    await t.settle();
    expect(t.snapshots().length).toBeGreaterThanOrEqual(10); // still answered, about once a second
    expect(t.snapshots().length).toBeLessThanOrEqual(12);
    expect(t.closeCode()).toBeNull();
    expect(t.msgs.some((m) => m.type === 'error')).toBe(false);
    // The client always ends on the series' current revision.
    expect(t.snapshots().at(-1)!.nextRevision).toBe(t.market.get(KEY)!.revision);
    t.ws.terminate();
    await t.app.close();
  });

  it('cycling unsubscribe/subscribe over many loaded series costs at most about 2 snapshots a second per connection', async () => {
    const t = await liveStreamApp({ TRACE_LIVE_SYMBOLS: 'BTC/USD,EUR/USD', TRACE_TD_CREDITS_PER_DAY: '0' }, { maxBars: 60 });
    const keys = ['BTC/USD', 'EUR/USD'].flatMap((s) => ['1min', '5min', '15min', '1h', '1day'].map((i) => twelveDataSeriesKey(s, i)));
    for (const k of keys) await t.market.ensure(k); // loaded by other visitors: subscribing costs no credit
    expect(keys.every((k) => (t.market.get(k)?.size() ?? 0) > 0)).toBe(true);
    const c = await t.connect();
    const A = keys.slice(0, 5);
    const B = keys.slice(5);
    // Up to 5 series at once (the resubscribe after hello) still get their snapshots at once.
    c.send('subscribe', A);
    await t.settle();
    expect(new Set(c.snapshots().map((m) => m.seriesKey))).toEqual(new Set(A));
    const before = c.snapshots().length;
    // 10 s at 10 messages per second (within the inbound budget), over 10 distinct loaded series. Before, every
    // subscribe of a group cost 5 snapshots (87 in this run, about 32 MB with full history).
    const cycle: Array<[string, string[]]> = [
      ['unsubscribe', A],
      ['subscribe', B],
      ['unsubscribe', B],
      ['subscribe', A],
    ];
    let lastSubscribeAt = 0;
    for (let i = 0; i < 100; i++) {
      const [type, ks] = cycle[i % cycle.length]!;
      if (i === 99) lastSubscribeAt = c.msgs.length;
      c.send(type, ks);
      await t.settle();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(cycle[99 % cycle.length]![0]).toBe('subscribe');
    const during = c.snapshots().length - before;
    expect(during).toBeGreaterThanOrEqual(10); // still answered
    expect(during).toBeLessThanOrEqual(2 * 10 + 2); // 2 per second
    // The last subscription is not starved: each of its series gets a snapshot within the budget (5 at 2 per second).
    await vi.advanceTimersByTimeAsync(3000);
    await t.settle();
    const answered = new Set(c.msgs.slice(lastSubscribeAt).filter((m) => m.type === 'series.snapshot').map((m) => m.seriesKey));
    expect(answered).toEqual(new Set(A));
    expect(c.errors()).toEqual([]);
    expect(c.closeCode()).toBeNull();
    expect(c.msgs.every((m, i) => i === 0 || m.seq === c.msgs[i - 1]!.seq + 1)).toBe(true);
    c.ws.terminate();
    await t.app.close();
  });

  it('a new subscription on a socket that has not drained gets its snapshot once it drains', async () => {
    const t = await streamApp();
    t.setBuffered(300 * 1024);
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    expect(t.snapshots()).toHaveLength(0);
    expect(t.msgs.some((m) => m.type === 'feed.status' && m.seriesKey === KEY)).toBe(true);
    t.setBuffered(0);
    await vi.advanceTimersByTimeAsync(300);
    await t.settle();
    expect(t.snapshots()).toHaveLength(1);
    t.ws.terminate();
    await t.app.close();
  });
});

describe('stream: inbound message budget', { timeout: 30_000 }, () => {
  it('closes with 1008 after a burst beyond 40 messages, and says why', async () => {
    const t = await streamApp();
    for (let i = 0; i < 60; i++) t.ws.send(t.frame('resync', [KEY], i));
    await t.settle();
    await vi.waitFor(() => expect(t.closeCode()).toBe(1008));
    const errors = t.msgs.filter((m) => m.type === 'error');
    expect(errors.at(-1)!.payload.code).toBe('RATE_LIMITED');
    // 40 messages were handled (all resyncs of an unknown subscription: answered with nothing), the rest were not.
    expect(errors.filter((m) => m.payload.code === 'RATE_LIMITED')).toHaveLength(1);
    await t.app.close();
  });

  it('a client sending 10 messages per second for 10 s stays connected', async () => {
    const t = await streamApp();
    for (let i = 0; i < 100; i++) {
      t.ws.send(t.frame('resync', [KEY], i));
      await t.settle();
      await vi.advanceTimersByTimeAsync(100);
    }
    await t.settle();
    expect(t.closeCode()).toBeNull();
    expect(t.msgs.some((m) => m.type === 'error')).toBe(false);
    t.ws.terminate();
    await t.app.close();
  });
});

describe('stream: stalled sockets', { timeout: 30_000 }, () => {
  it('terminates a socket whose send buffer stays above 8 MB for 5 s', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    t.setBuffered(9 * 1024 * 1024);
    t.ws.send('not json'); // any reply checks the buffer
    await t.settle();
    await vi.advanceTimersByTimeAsync(4900);
    await t.settle();
    expect(t.closeCode()).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await t.settle();
    await vi.waitFor(() => expect(t.closeCode()).toBe(1006)); // terminated, no close handshake
    await t.app.close();
  });

  it('keeps a socket whose buffer drains below the cap within 5 s', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    t.setBuffered(9 * 1024 * 1024);
    t.ws.send('not json');
    await t.settle();
    await vi.advanceTimersByTimeAsync(2000);
    t.setBuffered(0);
    await vi.advanceTimersByTimeAsync(4000);
    await t.settle();
    expect(t.closeCode()).toBeNull();
    t.ws.terminate();
    await t.app.close();
  });

  it('terminates a socket that stays above HIGH_WATER (2 MB) for 45 s, so its series stop counting as watched', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    expect(t.market.get(KEY)!.subscriberCount()).toBe(1);
    // Backpressure keeps such a buffer near 2-3 MB, far below the 8 MB hard cap, so this is what ends it.
    t.setBuffered(3 * 1024 * 1024);
    t.ws.send('not json'); // any reply checks the buffer
    await t.settle();
    await vi.advanceTimersByTimeAsync(44_000);
    await t.settle();
    expect(t.closeCode()).toBeNull();
    await vi.advanceTimersByTimeAsync(1_500);
    await t.settle();
    await vi.waitFor(() => expect(t.closeCode()).toBe(1006)); // terminated, no close handshake
    await vi.waitFor(() => expect(t.market.get(KEY)!.subscriberCount()).toBe(0));
    await t.app.close();
  });

  it('terminates a socket above LOW_WATER (256 KB) whose snapshot has waited 45 s for it to drain', async () => {
    const t = await streamApp();
    t.setBuffered(300 * 1024);
    t.ws.send(t.frame('subscribe', [KEY])); // the snapshot waits for the buffer to drain
    await t.settle();
    expect(t.snapshots()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(44_000);
    await t.settle();
    expect(t.closeCode()).toBeNull();
    await vi.advanceTimersByTimeAsync(1_500);
    await t.settle();
    await vi.waitFor(() => expect(t.closeCode()).toBe(1006));
    await t.app.close();
  });

  it('keeps a slow client that keeps reading while several snapshots wait for it, even past 45 s', async () => {
    const t = await liveStreamApp({ TRACE_LIVE_SYMBOLS: 'BTC/USD', TRACE_TD_CREDITS_PER_DAY: '0' });
    const keys = ['1min', '5min', '15min', '1h', '1day'].map((i) => twelveDataSeriesKey('BTC/USD', i));
    for (const k of keys) await t.market.ensure(k);
    // No polls from here on: a delta that happens to go out while the buffer is low must not be what saves the socket.
    t.market.stop();
    const c = await t.connect();
    // Model the socket's send buffer: every frame adds its bytes, and the client reads at a steady rate.
    const server = t.server(0);
    let buffered = 0;
    let rate = 0; // bytes per second, set from the first snapshot's size
    Object.defineProperty(server, 'bufferedAmount', { configurable: true, get: () => buffered });
    const sendFrame = server.send.bind(server);
    (server as unknown as { send: (d: string) => void }).send = (d: string) => {
      buffered += Buffer.byteLength(d);
      sendFrame(d);
    };
    const reader = setInterval(() => {
      buffered = Math.max(0, buffered - rate / 10);
    }, 100);
    const start = Date.now();
    c.send('subscribe', keys);
    await t.settle();
    // The first snapshot goes at once; the other four wait for the buffer to drain below 256 KB. Each then takes
    // about 14 s to drain, so the last one arrives after more than 45 s of continuous backlog.
    expect(c.snapshots()).toHaveLength(1);
    const size = c.snapshots()[0]!.bytes;
    expect(size).toBeGreaterThan(256 * 1024);
    rate = size / 14;
    for (let s = 0; s < 120 && c.closeCode() === null && c.snapshots().length < keys.length; s++) {
      await vi.advanceTimersByTimeAsync(1000);
      await t.settle();
    }
    expect(c.closeCode()).toBeNull(); // it kept reading, so it was never terminated
    expect(new Set(c.snapshots().map((m) => m.seriesKey))).toEqual(new Set(keys));
    expect(Date.now() - start).toBeGreaterThan(45_000);
    clearInterval(reader);
    c.ws.terminate();
    await t.app.close();
  });

  it('keeps a socket that is behind but has nothing waiting, and one that drains in time', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    t.setBuffered(1024 * 1024); // between LOW_WATER and HIGH_WATER, nothing waiting for it: keeping up
    t.ws.send('not json');
    await t.settle();
    await vi.advanceTimersByTimeAsync(60_000);
    await t.settle();
    expect(t.closeCode()).toBeNull();
    t.setBuffered(3 * 1024 * 1024); // falls behind for 30 s, then reads again
    t.ws.send('not json');
    await t.settle();
    await vi.advanceTimersByTimeAsync(30_000);
    t.setBuffered(0);
    await vi.advanceTimersByTimeAsync(30_000); // a heartbeat sees it keeping up
    await t.settle();
    expect(t.closeCode()).toBeNull();
    t.setBuffered(3 * 1024 * 1024); // falling behind again starts a new 45 s window
    t.ws.send('not json');
    await t.settle();
    await vi.advanceTimersByTimeAsync(40_000);
    await t.settle();
    expect(t.closeCode()).toBeNull();
    t.ws.terminate();
    await t.app.close();
  });
});

describe('stream: refused connections', { timeout: 30_000 }, () => {
  it('a connection without a session cannot open series (or spend credits) while it is being closed', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('WebSocket', undefined);
    vi.stubGlobal('fetch', fakeTwelveDataFetch(fetched));
    try {
      const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'live', TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD', TWELVE_DATA_API_KEY: 'test-key-0123456789' }));
      await built.app.ready();
      const k = 'ser_td_ETH-USD_5min';
      expect(built.market.knows(k)).toBe(true);
      // Sent as soon as the upgrade completes, before the client has read the server's close frame (a raw client can
      // always pipeline frames like this).
      let closeCode: number | null = null;
      const ws = await built.app.injectWS('/api/v1/stream', { headers: { origin: ORIGIN } }, {
        onOpen: (c: WebSocket) => {
          c.on('close', (code: number) => {
            closeCode = code;
          });
          c.send(JSON.stringify({ protocolVersion: 1, requestId: 'req_x', type: 'subscribe', payload: { seriesKeys: [k] } }));
        },
      } as never);
      // The server closes after the client's frame was already on the wire: by then it has seen (and ignored) it.
      await vi.waitFor(() => expect(closeCode).toBe(4401), { timeout: 10_000 }); // real timers: allow for a loaded machine
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect(built.market.get(k)).toBeUndefined();
      expect(fetched).not.toContain('ETH/USD 5min');
      ws.terminate();
      await built.app.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('stream: Twelve Data credits for first loads', { timeout: 30_000 }, () => {
  it('subscribing to curated series that are not loaded yet is charged to the per-session and per-address budget', async () => {
    vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const fetched: string[] = [];
    vi.stubGlobal('WebSocket', undefined);
    vi.stubGlobal('fetch', fakeTwelveDataFetch(fetched));
    const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'live', TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD,EUR/USD', TWELVE_DATA_API_KEY: 'test-key-0123456789', TRACE_TD_CREDITS_PER_MIN: '1000' }));
    const { app, market } = built;
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const ws = await app.injectWS('/api/v1/stream', { headers: { cookie, origin: ORIGIN } });
    const msgs: Msg[] = [];
    let closeCode: number | null = null;
    ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
    ws.on('close', (code: number) => {
      closeCode = code;
    });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    const send = (type: string, key: string, n: number) => ws.send(JSON.stringify({ protocolVersion: 1, requestId: `req_s${n}`, type, payload: { seriesKeys: [key] } }));
    const unloaded = market
      .instruments()
      .flatMap((i) => i.seriesOptions.map((o) => o.seriesKey))
      .filter((k) => market.spec(k)?.kind === 'live' && !market.get(k));
    // One session and one address: the tighter of the two per-minute limits applies.
    const limit = Math.min(SERIES_CREDIT_LIMITS.perSessionPerMinute, SERIES_CREDIT_LIMITS.perAddressPerMinute);
    expect(unloaded.length).toBeGreaterThan(limit + 1);
    for (let i = 0; i <= limit; i++) {
      send('subscribe', unloaded[i]!, i);
      await settle();
      send('unsubscribe', unloaded[i]!, 100 + i); // stays within 5 subscriptions per connection
      await settle();
      await vi.advanceTimersByTimeAsync(200);
    }
    const errors = msgs.filter((m) => m.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.payload).toMatchObject({ requestId: `req_s${limit}`, code: 'RATE_LIMITED' });
    expect(errors[0]!.payload.message).toMatch(/shared Twelve Data credits/);
    // The refused series was neither created nor fetched; the ones before it were.
    const refused = market.spec(unloaded[limit]!)!;
    expect(market.get(unloaded[limit]!)).toBeUndefined();
    expect(fetched).not.toContain(`${refused.symbol} ${refused.interval}`);
    for (const k of unloaded.slice(0, limit)) expect(market.get(k)).toBeDefined();
    // Series that are already loaded cost nothing and still subscribe, on the same open connection.
    const before = msgs.length;
    send('subscribe', unloaded[0]!, 200);
    await settle();
    expect(msgs.slice(before).some((m) => m.type === 'series.snapshot' && m.seriesKey === unloaded[0])).toBe(true);
    expect(msgs.slice(before).some((m) => m.type === 'error')).toBe(false);
    expect(closeCode).toBeNull();
    ws.terminate();
    await app.close();
  });

  it('people opening a series while its first load is in flight share that load and are not charged for it', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const k = twelveDataSeriesKey('ETH/USD', '5min');
    const t = await liveStreamApp({ TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD' }, { hold: (s, i) => (s === 'ETH/USD' && i === '5min' ? held : undefined) });
    // More people at one address (a venue behind one NAT) than its per-minute budget, all opening the series in its
    // loading window (as after a deploy, when every tab resubscribes at once).
    const people = [];
    for (let i = 0; i < SERIES_CREDIT_LIMITS.perAddressPerMinute + 1; i++) {
      const c = await t.connect();
      c.send('subscribe', [k]);
      await t.settle();
      people.push(c);
    }
    expect(t.fetched.filter((f) => f === 'ETH/USD 5min')).toHaveLength(1); // one credit spent
    expect(people.flatMap((c) => c.errors())).toEqual([]); // and nobody refused
    release();
    await t.settle();
    for (const c of people) expect(c.snapshots().some((m) => m.seriesKey === k && (m.payload.bars?.length ?? 0) > 0)).toBe(true);
    // Only the load that was started was charged: the first person (and the address) may still open limit - 1 more
    // series that are not loaded; the next is refused, and the error names that series.
    const limit = Math.min(SERIES_CREDIT_LIMITS.perSessionPerMinute, SERIES_CREDIT_LIMITS.perAddressPerMinute);
    const unloaded = t.market
      .instruments()
      .flatMap((i) => i.seriesOptions.map((o) => o.seriesKey))
      .filter((x) => t.market.spec(x)?.kind === 'live' && !t.market.get(x));
    expect(unloaded.length).toBeGreaterThanOrEqual(limit);
    const first = people[0]!;
    for (const x of unloaded.slice(0, limit - 1)) {
      first.send('subscribe', [x]);
      await t.settle();
    }
    expect(first.errors()).toEqual([]);
    const refusedId = first.send('subscribe', [unloaded[limit - 1]!]);
    await t.settle();
    expect(first.errors()).toHaveLength(1);
    expect(first.errors()[0]).toMatchObject({ seriesKey: unloaded[limit - 1], payload: { requestId: refusedId, code: 'RATE_LIMITED' } });
    expect(t.market.get(unloaded[limit - 1]!)).toBeUndefined();
    for (const c of people) c.ws.terminate();
    await t.app.close();
  });
});

describe('stream: per-series errors', { timeout: 30_000 }, () => {
  it('an error about one series of a request names it, and the other series are still served', async () => {
    const t = await streamApp();
    t.ws.send(JSON.stringify({ protocolVersion: 1, requestId: 'req_two', type: 'subscribe', payload: { seriesKeys: ['ser_td_NOPE_1min', KEY] } }));
    await t.settle();
    const errors = t.msgs.filter((m) => m.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ seriesKey: 'ser_td_NOPE_1min', payload: { requestId: 'req_two', code: 'NOT_FOUND' } });
    expect(t.snapshots().map((m) => m.seriesKey)).toEqual([KEY]);
    t.ws.send(JSON.stringify({ protocolVersion: 1, requestId: 'req_re', type: 'resync', payload: { seriesKeys: ['ser_td_NOPE_5min'] } }));
    await t.settle();
    expect(t.msgs.filter((m) => m.type === 'error').at(-1)).toMatchObject({ seriesKey: 'ser_td_NOPE_5min', payload: { requestId: 'req_re', code: 'NOT_FOUND' } });
    t.ws.terminate();
    await t.app.close();
  });
});

describe('stream: exchange timing for the latency meter', { timeout: 30_000 }, () => {
  it('a delta from an exact-time source carries sourceTime and sentAt; other deltas carry neither', async () => {
    const t = await streamApp();
    t.ws.send(t.frame('subscribe', [KEY]));
    await t.settle();
    const buffer = t.market.get(KEY)!;
    const last = buffer.last()!;
    const bump = (close: string): Bar => ({ ...last, close, high: close > last.high ? close : last.high, low: close < last.low ? close : last.low });

    buffer.upsert([bump('1000001')], 'live', T0 - 120);
    buffer.upsert([bump('1000002')], 'live', T0 - 80); // same frame: the newest trade time wins
    await vi.advanceTimersByTimeAsync(40);
    await t.settle();
    const timed = t.msgs.filter((m) => m.type === 'bars.delta').map((m) => m.payload as unknown as { sourceTime?: number; sentAt?: number });
    expect(timed.length).toBeGreaterThanOrEqual(1);
    for (const p of timed) expect(typeof p.sentAt).toBe('number');
    // Whether the two land in one frame or two, the newest frame carries the newest trade time.
    expect(timed[timed.length - 1]!.sourceTime).toBe(T0 - 80);
    if (timed.length === 1) expect(timed[0]!.sourceTime).toBe(T0 - 80);
    else expect(timed[0]!.sourceTime).toBe(T0 - 120);

    buffer.upsert([bump('1000003')], 'live');
    await vi.advanceTimersByTimeAsync(40);
    await t.settle();
    const all = t.msgs.filter((m) => m.type === 'bars.delta');
    const plain = all[all.length - 1]!.payload as unknown as Record<string, unknown>;
    expect('sourceTime' in plain).toBe(false);
    expect('sentAt' in plain).toBe(false);
    t.ws.terminate();
  });
});
