// Stream client: one outstanding resync per series, and a watchdog that drops a connection that has gone silent.
import { PROTOCOL_VERSION, type Bar } from '@trace/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SeriesStore } from './marketStore.ts';
import { REFUSED_RETRY_JITTER_MS, REFUSED_RETRY_MS, RESYNC_RETRY_MS, StreamClient, type StreamError, type StreamState } from './streamClient.ts';

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: Array<{ type: string; requestId: string; payload: { seriesKeys: string[] } }> = [];
  closed = false;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.closed = true;
  }
}

function bar(i: number): Bar {
  return {
    id: `S:${i}`,
    time: { kind: 'instant', timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() },
    endAt: null,
    open: '1',
    high: '1',
    low: '1',
    close: '1',
    volume: null,
    volumeMeaning: 'unavailable',
    origin: 'provider_history',
    quality: { phase: 'interval_ended', observedCoverage: 'unknown', reconciliation: 'provider_reconciled', reasons: [] },
  } as Bar;
}

let states: StreamState[];
let errors: StreamError[];
let opened: string[];
let client: StreamClient;
let store: SeriesStore;
let seq: number;

const socket = () => FakeSocket.all[FakeSocket.all.length - 1]!;
const resyncs = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'resync');
function deliver(ws: FakeSocket, m: Record<string, unknown>) {
  ws.onmessage?.({ data: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, connectionId: 'conn_1', seq: ++seq, seriesKey: null, baseRevision: null, nextRevision: null, ...m }) });
}
const hello = (ws: FakeSocket, heartbeatIntervalMs = 10_000) => deliver(ws, { type: 'hello', payload: { heartbeatIntervalMs, maxSubscriptions: 5 } });
const snapshot = (ws: FakeSocket, revision: string) =>
  deliver(ws, { type: 'series.snapshot', seriesKey: 'S', nextRevision: revision, payload: { series: { seriesKey: 'S' }, bars: [bar(0), bar(1)], reasons: [] } });
const delta = (ws: FakeSocket, base: string, next: string) =>
  deliver(ws, { type: 'bars.delta', seriesKey: 'S', baseRevision: base, nextRevision: next, payload: { upserts: [bar(1)], removedBarIds: [], reason: 'live' } });
const heartbeat = (ws: FakeSocket) => deliver(ws, { type: 'heartbeat', payload: { serverTime: new Date().toISOString() } });

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  seq = 0;
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
  vi.stubGlobal('WebSocket', FakeSocket);
  states = [];
  errors = [];
  opened = [];
  client = new StreamClient(
    (s) => states.push(s),
    () => {},
    (e) => errors.push(e),
    (k) => opened.push(k),
  );
  store = new SeriesStore('S');
  client.start();
  client.watch(store);
});

afterEach(() => {
  client.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('resync requests', () => {
  it('one broken delta chain asks for one resync, not one per following delta', () => {
    const ws = socket();
    hello(ws);
    snapshot(ws, 'r1');
    delta(ws, 'rX', 'rY'); // does not chain from r1
    for (let k = 0; k < 20; k++) delta(ws, `rY${k}`, `rY${k + 1}`);
    expect(resyncs(ws)).toHaveLength(1);
    expect(resyncs(ws)[0]!.payload.seriesKeys).toEqual(['S']);
    expect(store.pendingResync).toBe(true);
  });

  it('asks again only when the snapshot has not arrived within the retry time', () => {
    const ws = socket();
    hello(ws);
    snapshot(ws, 'r1');
    delta(ws, 'rX', 'rY');
    vi.advanceTimersByTime(RESYNC_RETRY_MS - 1);
    delta(ws, 'rY', 'rZ');
    expect(resyncs(ws)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    heartbeat(ws); // keeps the watchdog quiet; not a delta
    delta(ws, 'rZ', 'rW');
    expect(resyncs(ws)).toHaveLength(2);
  });

  it('the resync snapshot clears the request, and chaining deltas apply again', () => {
    const ws = socket();
    hello(ws);
    snapshot(ws, 'r1');
    delta(ws, 'rX', 'rY');
    snapshot(ws, 'r5');
    expect(store.pendingResync).toBe(false);
    delta(ws, 'r5', 'r6');
    expect(store.revision).toBe('r6');
    // A new break right after is asked for at once: the earlier request was answered.
    delta(ws, 'rQ', 'rR');
    expect(resyncs(ws)).toHaveLength(2);
  });

  it('a series waiting for its first snapshot after a reconnect does not ask again on every delta', () => {
    const ws = socket();
    hello(ws);
    snapshot(ws, 'r1');
    ws.onclose?.(); // the connection drops
    vi.advanceTimersByTime(2000);
    const next = socket();
    expect(next).not.toBe(ws);
    seq = 0;
    hello(next); // resubscribes; the subscribe answer is the resync
    expect(next.sent.map((m) => m.type)).toEqual(['subscribe']);
    delta(next, 'r1', 'r2'); // pending: refused, but no extra resync
    expect(resyncs(next)).toHaveLength(0);
  });
});

describe('refusals', () => {
  const subscribes = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'subscribe');
  const refuse = (ws: FakeSocket, requestId: string, seriesKey: string | null, code = 'RATE_LIMITED', message = 'Too many new series right now; try again in a minute.') =>
    deliver(ws, { type: 'error', seriesKey, payload: { requestId, code, message } });
  const status = (ws: FakeSocket, seriesKey: string) =>
    deliver(ws, { type: 'feed.status', seriesKey, baseRevision: 'r0', nextRevision: 'r0', payload: { state: 'live', detail: null } });

  it("a refused subscribe is reported with the series it was for, in the server's words", () => {
    const ws = socket();
    hello(ws);
    const subscribe = subscribes(ws)[0]!;
    const refusal = "Opening new series uses this server's shared Twelve Data credits: at most 10 per minute per session.";
    refuse(ws, subscribe.requestId, null, 'RATE_LIMITED', refusal);
    expect(errors).toEqual([{ code: 'RATE_LIMITED', message: refusal, seriesKeys: ['S'], automatic: false, retrying: true }]);
    // An error the server could not tie to a request names no series and is not retried.
    deliver(ws, { type: 'error', payload: { requestId: null, code: 'RATE_LIMITED', message: 'Too many messages.' } });
    expect(errors[1]).toEqual({ code: 'RATE_LIMITED', message: 'Too many messages.', seriesKeys: [], automatic: false, retrying: false });
  });

  it('a refusal that names its series blames only that series, and later refusals of the same request still map', () => {
    const other = new SeriesStore('T');
    const ws = socket();
    client.watch(other); // before hello: nothing is sent yet
    hello(ws, 600_000);
    const subscribe = subscribes(ws)[0]!;
    expect(subscribe.payload.seriesKeys).toEqual(['S', 'T']);
    refuse(ws, subscribe.requestId, 'T');
    status(ws, 'S'); // S opened normally
    expect(errors.map((e) => e.seriesKeys)).toEqual([['T']]);
    // A second refusal of the same request (another series) is still tied to it.
    refuse(ws, subscribe.requestId, 'S', 'NOT_FOUND', 'Unknown series S.');
    expect(errors[1]).toMatchObject({ code: 'NOT_FOUND', seriesKeys: ['S'], retrying: false });
    // Without a series named, the whole request is meant (an older server).
    refuse(ws, subscribe.requestId, null);
    expect(errors[2]!.seriesKeys).toEqual(['S', 'T']);
  });

  it('asks for a rate-limited series again after about a minute, alone, until it opens; never in a tight loop', () => {
    const ws = socket();
    hello(ws, 600_000); // a long heartbeat keeps the watchdog quiet while time moves on
    refuse(ws, subscribes(ws)[0]!.requestId, 'S');
    vi.advanceTimersByTime(REFUSED_RETRY_MS - 1);
    expect(subscribes(ws)).toHaveLength(1);
    vi.advanceTimersByTime(REFUSED_RETRY_JITTER_MS + 1);
    expect(subscribes(ws)).toHaveLength(2);
    const retry = subscribes(ws)[1]!;
    expect(retry.payload.seriesKeys).toEqual(['S']);

    // Refused again: reported as the automatic retry, and asked once more a minute later.
    refuse(ws, retry.requestId, 'S');
    expect(errors[1]).toMatchObject({ seriesKeys: ['S'], automatic: true, retrying: true });
    vi.advanceTimersByTime(REFUSED_RETRY_MS + REFUSED_RETRY_JITTER_MS);
    const third = subscribes(ws)[2]!;
    expect(subscribes(ws)).toHaveLength(3);

    // It opens: the refusal is over, nothing more is sent.
    status(ws, 'S');
    expect(opened).toEqual(['S']);
    vi.advanceTimersByTime(10 * (REFUSED_RETRY_MS + REFUSED_RETRY_JITTER_MS));
    expect(subscribes(ws)).toHaveLength(3);
    expect(third.payload.seriesKeys).toEqual(['S']);
  });

  it('does not retry an unknown series, nor one that is no longer wanted', () => {
    const ws = socket();
    hello(ws, 600_000);
    refuse(ws, subscribes(ws)[0]!.requestId, 'S', 'NOT_FOUND', 'Unknown series S.');
    vi.advanceTimersByTime(2 * (REFUSED_RETRY_MS + REFUSED_RETRY_JITTER_MS));
    expect(subscribes(ws)).toHaveLength(1);

    const other = new SeriesStore('T');
    client.watch(other);
    refuse(ws, subscribes(ws)[1]!.requestId, 'T');
    client.unwatch('T');
    vi.advanceTimersByTime(2 * (REFUSED_RETRY_MS + REFUSED_RETRY_JITTER_MS));
    expect(subscribes(ws)).toHaveLength(2);
    expect(opened).toEqual([]);
  });
});

describe('heartbeat watchdog', () => {
  it('keeps a connection that delivers heartbeats', () => {
    const ws = socket();
    hello(ws, 10_000);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(10_000);
      heartbeat(ws);
    }
    expect(ws.closed).toBe(false);
    expect(states.at(-1)).toBe('open');
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('drops a silent connection after 2.5 heartbeat intervals and reconnects, showing reconnecting', () => {
    const ws = socket();
    hello(ws, 10_000);
    snapshot(ws, 'r1');
    vi.advanceTimersByTime(25_000); // exactly 2.5 intervals: not yet
    expect(ws.closed).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(ws.closed).toBe(true);
    expect(ws.onmessage).toBeNull(); // detached: a late close or message from it is ignored
    expect(states.at(-1)).toBe('reconnecting');
    expect(store.pendingResync).toBe(true);
    vi.advanceTimersByTime(1500); // backoff 1 s plus at most 0.5 s jitter
    expect(FakeSocket.all).toHaveLength(2);
    expect(states.at(-1)).toBe('reconnecting'); // not "connecting": it was open before
  });

  it('uses the interval the server announces', () => {
    const ws = socket();
    hello(ws, 2000);
    vi.advanceTimersByTime(5000);
    expect(ws.closed).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(ws.closed).toBe(true);
  });

  it('gives up on a connection that never says hello', () => {
    const ws = socket();
    vi.advanceTimersByTime(26_000);
    expect(ws.closed).toBe(true);
    expect(states.at(-1)).toBe('reconnecting');
  });

  it('stops watching once stopped', () => {
    const ws = socket();
    hello(ws);
    client.stop();
    ws.onclose?.();
    expect(states.at(-1)).toBe('closed');
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});
