// Workspace concurrency and staleness rules, run against an in-memory server that applies the real optimistic
// revision rule (a PATCH or capture whose expectedViewRevision is not the current one answers 409).
// Ordering never depends on wall-clock time: a request the test wants "in flight" is held on an explicit gate and
// released by the test, the test waits on conditions (never on sleeps), and deadlines run on fake timers.
import type { Bar, SeriesIdentity } from '@trace/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Json = Record<string, unknown>;
interface Req {
  method: string;
  path: string;
  body: Json | null;
}

const KEY = (interval: string) => `ser_td_BTC-USD_${interval}`;
const K1 = KEY('1min');
const K5 = KEY('5min');
const K15 = KEY('15min');

function identity(interval: string): SeriesIdentity {
  return {
    seriesKey: KEY(interval),
    provider: 'twelve_data',
    symbol: 'BTC/USD',
    venue: null,
    assetType: 'crypto',
    currency: 'USD',
    exchangeTimezone: 'UTC',
    interval,
    sessionPolicy: 'continuous',
    adjustment: 'none',
    priceBasis: 'trade',
  };
}

function bar(seriesKey: string, i: number): Bar {
  return {
    id: `${seriesKey}:${i}`,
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

const bars = (seriesKey: string, n: number) => Array.from({ length: n }, (_, i) => bar(seriesKey, i));
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const failure = (status: number, code: string, message = code, extra: { retryable?: boolean; retryAfter?: number } = {}) =>
  json(status, { requestId: 'r', error: { code, message, retryable: extra.retryable ?? false } }, extra.retryAfter ? { 'retry-after': String(extra.retryAfter) } : {});
const evaluated = (matches = 0) =>
  json(200, {
    evaluationId: 'evl_1',
    snapshotId: 'snp_1',
    evidence: [],
    matches: [],
    reasons: [],
    nextCursor: null,
    summary: { endpoints: 10, evaluated: 10, matches, noMatch: 10 - matches, insufficient: 0, unavailable: 0 },
  });

/** Resolves with the gate, or rejects with the signal's reason when the request is aborted (as fetch does). */
function abortable(gate: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  if (!signal) return gate;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    void gate.then(resolve);
  });
}

/** In-memory Trace server. `route` can answer a request first (return undefined to fall through). */
function fakeServer(opts: { route?: (r: Req) => Response | Promise<Response> | undefined } = {}) {
  const s = {
    inv: null as null | { id: string; title: string; viewRevision: number; view: Json },
    requests: [] as Req[],
    snapshots: new Map<string, { series: SeriesIdentity; bars: Bar[]; context: Json }>(),
    snapshotCount: 0,
    /** Requests received and not answered yet. */
    inflight: 0,
  };
  const holds: Array<{ match: (r: Req) => boolean; gate: Promise<void>; once: boolean; used: boolean }> = [];

  /**
   * Matching requests wait until release() (an answer that is on its way); a hold never released is a stalled
   * connection. With `once`, only the first matching request waits.
   */
  const hold = (match: (r: Req) => boolean, o: { once?: boolean } = {}) => {
    let open!: () => void;
    const entry = { match, gate: new Promise<void>((r) => (open = r)), once: o.once ?? false, used: false };
    holds.push(entry);
    return {
      release: () => {
        holds.splice(holds.indexOf(entry), 1);
        open();
      },
    };
  };

  const instruments = [{ symbol: 'BTC/USD', name: 'Bitcoin', venue: null, assetType: 'crypto', currency: 'USD', seriesOptions: ['1min', '5min', '15min'].map(identity) }];
  const answer = async (r: Req): Promise<Response> => {
    const custom = await opts.route?.(r);
    if (custom) return custom;
    const { method, body, path } = r;
    if (path === '/api/v1/session') return json(201, { csrfToken: 'c' });
    if (path.startsWith('/api/v1/instruments')) return json(200, { items: instruments, nextCursor: null, defaultSeriesKey: K1 });
    if (path === '/api/v1/investigations' && method === 'POST') {
      s.inv = { id: 'inv_1', title: String(body!.title), viewRevision: 1, view: body!.view as Json };
      return json(201, { investigation: s.inv });
    }
    if (path === '/api/v1/investigations/inv_1' && method === 'GET') return json(200, { investigation: s.inv });
    if (path === '/api/v1/investigations/inv_1' && method === 'PATCH') {
      if (body!.expectedViewRevision !== s.inv!.viewRevision) return failure(409, 'STALE_VIEW_REVISION');
      s.inv = { ...s.inv!, viewRevision: s.inv!.viewRevision + 1, view: body!.view as Json };
      return json(200, { investigation: s.inv });
    }
    if (path === '/api/v1/investigations/inv_1/snapshots') {
      if (body!.expectedViewRevision !== s.inv!.viewRevision) return failure(409, 'STALE_VIEW_REVISION');
      if (body!.seriesKey !== s.inv!.view.seriesKey) return failure(422, 'UNSUPPORTED_OPERATION', 'The requested series is not the investigation’s series.');
      const series = identity(String(body!.seriesKey).split('_').pop()!);
      const id = `snp_${++s.snapshotCount}`;
      const snapshot = { id, investigationId: 'inv_1', viewRevision: s.inv!.viewRevision, series, dataRevision: body!.requestedDataRevision, capturedAt: '2026-12-13T10:00:00Z', context: body!.context };
      s.snapshots.set(id, { series, bars: bars(series.seriesKey, 3), context: body!.context as Json });
      return json(201, { snapshot, capturedNewerRevision: false });
    }
    const snap = /^\/api\/v1\/snapshots\/(snp_\d+)\?/.exec(path);
    if (snap && method === 'GET') {
      const stored = s.snapshots.get(snap[1]!)!;
      return json(200, { snapshot: { id: snap[1], series: stored.series, context: stored.context, dataRevision: 'r1', capturedAt: '2026-12-13T10:00:00Z' }, bars: stored.bars, nextCursor: null });
    }
    return failure(404, 'NOT_FOUND', `no route ${method} ${path}`);
  };
  const fetchImpl = async (path: string, init: { method?: string; body?: string; signal?: AbortSignal | null } = {}) => {
    const r: Req = { method: init.method ?? 'GET', path, body: init.body ? (JSON.parse(init.body) as Json) : null };
    s.requests.push(r);
    s.inflight += 1;
    try {
      const held = holds.find((h) => !(h.once && h.used) && h.match(r));
      if (held) held.used = true;
      // Always answer asynchronously, like a network.
      await abortable(held?.gate ?? Promise.resolve(), init.signal);
      return await answer(r);
    } finally {
      s.inflight -= 1;
    }
  };
  return { s, fetchImpl, hold };
}

type Server = ReturnType<typeof fakeServer>;

async function loadWorkspace(server: Server) {
  vi.resetModules();
  const mem = new Map<string, string>();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', origin: 'http://localhost' });
  vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
  const sockets: FakeSocket[] = [];
  vi.stubGlobal(
    'WebSocket',
    class {
      static OPEN = 1;
      readyState = 1;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: unknown = null;
      sent: Json[] = [];
      constructor() {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(JSON.parse(data) as Json);
      }
      close() {}
    },
  );
  // The preview worker never answers here: these tests are about the server path.
  vi.stubGlobal(
    'Worker',
    class {
      onmessage: unknown = null;
      onerror: unknown = null;
      postMessage() {}
      terminate() {}
    },
  );
  vi.stubGlobal('fetch', server.fetchImpl);
  const ws = await import('./workspace.ts');
  const switcher = await import('../components/IntervalSwitcher.tsx');
  await ws.boot();
  return { ws, switcher, sockets };
}

interface FakeSocket {
  onmessage: ((ev: { data: string }) => void) | null;
  sent: Json[];
}

type Workspace = Awaited<ReturnType<typeof loadWorkspace>>['ws'];

/** Waits for a condition, checking often; the timeout only bounds a broken test. */
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 5 });

/** Waits until every request has been answered and no switch or pin is still saving. */
async function settled(server: Server, ws: Workspace) {
  await until(() => {
    expect(server.s.inflight).toBe(0);
    expect(ws.useWorkspace.getState().switchingTo).toBeNull();
    expect(ws.useWorkspace.getState().pinning).toBe(false);
  });
}

const patches = (s: { requests: Req[] }) => s.requests.filter((r) => r.method === 'PATCH');
const captures = (s: { requests: Req[] }) => s.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/snapshots'));
const isSnapshotRead = (r: Req) => r.method === 'GET' && r.path.startsWith('/api/v1/snapshots/');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('view writes are serialized', { timeout: 30_000 }, () => {
  it('two quick interval keys end on the second choice, with no conflict notice', async () => {
    const server = fakeServer();
    const { ws, switcher } = await loadWorkspace(server);
    expect(ws.useWorkspace.getState().seriesKey).toBe(K1);
    const first = server.hold((r) => r.method === 'PATCH', { once: true });

    switcher.switchInterval('5m');
    await until(() => expect(patches(server.s)).toHaveLength(1));
    switcher.switchInterval('15m');
    first.release();
    await settled(server, ws);

    const st = ws.useWorkspace.getState();
    expect(st.seriesKey).toBe(K15);
    expect(st.notice).toBeNull();
    // Two PATCHes, each sent with the revision the previous one returned: 1 -> 2 -> 3.
    expect(patches(server.s).map((r) => r.body!.expectedViewRevision)).toEqual([1, 2]);
    expect(server.s.inv!.view.seriesKey).toBe(K15);
    expect(server.s.inv!.viewRevision).toBe(3);
    expect(st.investigation!.viewRevision).toBe(3);
  });

  it('pressing the same interval twice while it saves sends one PATCH', async () => {
    const server = fakeServer();
    const { ws, switcher } = await loadWorkspace(server);
    const first = server.hold((r) => r.method === 'PATCH', { once: true });
    switcher.switchInterval('5m');
    await until(() => expect(patches(server.s)).toHaveLength(1));
    switcher.switchInterval('5m');
    first.release();
    await settled(server, ws);
    expect(patches(server.s)).toHaveLength(1);
    expect(ws.useWorkspace.getState().seriesKey).toBe(K5);
    expect(ws.useWorkspace.getState().notice).toBeNull();
  });

  it('choosing the shown interval again while another one saves goes back to it', async () => {
    const server = fakeServer();
    const { ws, switcher } = await loadWorkspace(server);
    const first = server.hold((r) => r.method === 'PATCH', { once: true });
    switcher.switchInterval('5m');
    await until(() => expect(patches(server.s)).toHaveLength(1));
    switcher.switchInterval('1m');
    first.release();
    await settled(server, ws);
    expect(ws.useWorkspace.getState().seriesKey).toBe(K1);
    expect(server.s.inv!.view.seriesKey).toBe(K1);
    expect(ws.useWorkspace.getState().notice).toBeNull();
  });

  it('a conflict from another tab says the change was not saved, and the next edit uses the fresh revision', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    // Another tab saves first.
    server.s.inv = { ...server.s.inv!, viewRevision: 2, view: { ...server.s.inv!.view, followLatest: false } };

    await ws.selectSeries(K15);
    let st = ws.useWorkspace.getState();
    expect(st.seriesKey).toBe(K1);
    expect(st.notice).toEqual({ tone: 'error', text: 'Another tab changed this investigation, so this change was not saved. Repeat it if you still want it.' });
    expect(st.investigation!.viewRevision).toBe(2);

    await ws.selectSeries(K15);
    st = ws.useWorkspace.getState();
    expect(st.seriesKey).toBe(K15);
    expect(server.s.inv!.viewRevision).toBe(3);
    // The other tab's edit is kept, not overwritten with this tab's stale copy.
    expect(server.s.inv!.view.followLatest).toBe(false);
  });

  it('patchView builds each document from the latest saved view', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    const a = ws.patchView((v) => ({ ...v, followLatest: false }));
    const b = ws.patchView((v) => ({ ...v, viewMode: 'briefing' }));
    await Promise.all([a, b]);
    expect(server.s.inv!.viewRevision).toBe(3);
    expect(server.s.inv!.view.followLatest).toBe(false);
    expect(server.s.inv!.view.viewMode).toBe('briefing');
  });
});

describe('a stalled request cannot hold the view queue', { timeout: 30_000 }, () => {
  it('a view write that never answers times out as a network failure, and the next edit goes through', async () => {
    const server = fakeServer();
    const { ws, switcher } = await loadWorkspace(server);
    server.hold((r) => r.method === 'PATCH', { once: true }); // never released: a stalled connection
    vi.useFakeTimers();

    switcher.switchInterval('5m');
    await until(() => expect(patches(server.s)).toHaveLength(1));
    expect(ws.useWorkspace.getState().switchingTo).toBe(K5);
    await vi.advanceTimersByTimeAsync(ws.VIEW_WRITE_TIMEOUT_MS);
    await settled(server, ws);
    expect(ws.useWorkspace.getState()).toMatchObject({
      seriesKey: K1,
      switchingTo: null,
      notice: { tone: 'error', text: 'Could not switch to BTC/USD 5m: the server could not be reached' },
    });

    await ws.selectSeries(K15);
    expect(ws.useWorkspace.getState().seriesKey).toBe(K15);
    expect(server.s.inv!.view.seriesKey).toBe(K15);
  });

  it('a capture that never answers ends the pin with a notice instead of "Pinning…" forever', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    server.hold((r) => captures({ requests: [r] }).length === 1, { once: true });
    vi.useFakeTimers();

    const pin = ws.pinView();
    await until(() => expect(captures(server.s)).toHaveLength(1));
    expect(ws.useWorkspace.getState().pinning).toBe(true);
    await vi.advanceTimersByTimeAsync(ws.VIEW_WRITE_TIMEOUT_MS);
    await pin;
    expect(ws.useWorkspace.getState()).toMatchObject({ pinning: false, pinned: null, notice: { tone: 'error', text: 'Could not pin this view: the server could not be reached.' } });

    await ws.pinView();
    expect(ws.useWorkspace.getState().pinned?.snapshot.id).toBe('snp_1');
  });

  it('a snapshot download that never answers ends the pin, so Run is not blocked for good', async () => {
    const server = fakeServer({ route: (r) => (r.path.endsWith('/evaluate') ? evaluated() : undefined) });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');
    server.hold(isSnapshotRead, { once: true }); // never released: the frozen bars stall on their way
    vi.useFakeTimers();

    const pin = ws.pinView();
    await until(() => expect(server.s.requests.some(isSnapshotRead)).toBe(true));
    expect(ws.useWorkspace.getState().pinning).toBe(true);
    // (Each check of `until` moves fake time on by 5 ms, so stay well clear of the deadline before crossing it.)
    await vi.advanceTimersByTimeAsync(ws.SNAPSHOT_READ_TIMEOUT_MS - 1000);
    expect(ws.useWorkspace.getState().pinning).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await pin;
    expect(ws.useWorkspace.getState()).toMatchObject({ pinning: false, pinned: null, notice: { tone: 'error', text: 'Could not pin this view: the server could not be reached.' } });
    vi.useRealTimers();

    // Run works again (on the live series: nothing was pinned on screen).
    const result = await ws.runRule();
    expect(result).toMatchObject({ phase: 'verified', basis: 'live' });
  });
});

describe('pinning is dropped when the person has moved on', { timeout: 30_000 }, () => {
  it('a snapshot that finishes downloading after an interval switch is not pinned', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    const download = server.hold(isSnapshotRead);

    const pin = ws.pinView();
    // Capture and PATCH answered; the frozen bars are still downloading.
    await until(() => expect(server.s.requests.some(isSnapshotRead)).toBe(true));
    expect(server.s.inv!.view.dataMode).toBe('snapshot');
    await ws.selectSeries(K5);
    download.release();
    await pin;
    await settled(server, ws);

    const st = ws.useWorkspace.getState();
    expect(st.seriesKey).toBe(K5);
    expect(st.pinned).toBeNull();
    expect(server.s.inv!.view).toMatchObject({ seriesKey: K5, dataMode: 'live', snapshotId: null });
  });

  it('a series switch frees Run at once, even while the old pin is still downloading', async () => {
    const server = fakeServer({ route: (r) => (r.path.endsWith('/evaluate') ? evaluated() : undefined) });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');
    ws.storeFor(K5).applySnapshot(identity('5min'), bars(K5, 30), 'r1');
    const download = server.hold(isSnapshotRead, { once: true });

    const oldPin = ws.pinView();
    await until(() => expect(server.s.requests.some(isSnapshotRead)).toBe(true));
    await ws.selectSeries(K5);
    expect(ws.useWorkspace.getState()).toMatchObject({ seriesKey: K5, pinning: false, notice: null });
    const run = await ws.runRule();
    expect(run).toMatchObject({ phase: 'verified', seriesKey: K5 });

    // A new pin on the new series owns the flag: the old pin ending does not clear it.
    const capture = server.hold((r) => captures({ requests: [r] }).length === 1, { once: true });
    const newPin = ws.pinView();
    expect(ws.useWorkspace.getState().pinning).toBe(true);
    download.release();
    await oldPin;
    expect(ws.useWorkspace.getState().pinning).toBe(true);
    capture.release();
    await newPin;
    await settled(server, ws);
    const st = ws.useWorkspace.getState();
    expect(st.pinning).toBe(false);
    expect(st.pinned?.snapshot.series.seriesKey).toBe(K5);
    expect(server.s.inv!.view).toMatchObject({ seriesKey: K5, dataMode: 'snapshot', snapshotId: st.pinned?.snapshot.id });
  });

  it('a switch made while the capture is on its way wins: the pin never rewrites the view', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    const capture = server.hold((r) => captures({ requests: [r] }).length === 1, { once: true });

    const pin = ws.pinView();
    await until(() => expect(captures(server.s)).toHaveLength(1));
    const switched = ws.selectSeries(K5);
    capture.release();
    await Promise.all([pin, switched]);
    await settled(server, ws);

    expect(patches(server.s).some((r) => (r.body!.view as Json).dataMode === 'snapshot')).toBe(false);
    expect(server.s.inv!.view).toMatchObject({ seriesKey: K5, dataMode: 'live' });
    expect(ws.useWorkspace.getState().pinned).toBeNull();
    expect(ws.useWorkspace.getState().pinning).toBe(false);
  });

  it('pins the newest loaded bars that fit, leaving two bars of slack under the 5,000-bar limit', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 5200), 'r1');
    await ws.pinView();
    const capture = captures(server.s)[0]!;
    // 5,200 loaded: the newest 4,998 are indexes 202..5199, so a bar closing during the capture (which evicts the
    // server's oldest bar) cannot pull the range's first bar out from under it.
    expect((capture.body!.context as Json).searchRange).toEqual({ fromBarId: `${K1}:202`, toBarId: `${K1}:5199` });
    expect(ws.useWorkspace.getState().pinned?.snapshot.id).toBe('snp_1');
  });
});

describe('Run while a pin is saving', { timeout: 30_000 }, () => {
  it('is refused with a notice, so it cannot write a live view after the pin', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');
    const pinWrite = server.hold((r) => r.method === 'PATCH', { once: true });

    const pin = ws.pinView();
    // The capture is answered and the pin's PATCH is on its way.
    await until(() => expect(patches(server.s)).toHaveLength(1));
    expect(await ws.runRule()).toBeNull();
    expect(ws.useWorkspace.getState().notice).toEqual({ tone: 'info', text: 'The view is being pinned. Run the rule again once it is pinned.' });
    pinWrite.release();
    await pin;
    await settled(server, ws);

    expect(patches(server.s)).toHaveLength(1);
    expect(captures(server.s)).toHaveLength(1);
    expect(ws.useWorkspace.getState().pinned?.snapshot.id).toBe('snp_1');
    expect(server.s.inv!.view).toMatchObject({ dataMode: 'snapshot', snapshotId: 'snp_1' });
    // The notice was about the pin in progress; it goes once the pin is shown.
    expect(ws.useWorkspace.getState().notice).toBeNull();
  });

  it('a live-watch match opened while pinning keeps its notification and says why', async () => {
    const server = fakeServer();
    const { ws } = await loadWorkspace(server);
    const lw = await import('./liveWatch.ts');
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');
    const toast = { id: 't1', seriesKey: K1, barId: `${K1}:29`, dataRevision: 'r1', query: { kind: 'sma_cross', period: 20, direction: 'up' }, barTime: bar(K1, 29).time } as never;
    lw.useLiveWatch.setState({ toasts: [toast] });
    const pinWrite = server.hold((r) => r.method === 'PATCH', { once: true });

    const pin = ws.pinView();
    await until(() => expect(patches(server.s)).toHaveLength(1));
    expect(await lw.openToast('t1')).toBeNull();
    expect(lw.useLiveWatch.getState().toasts.map((t) => t.id)).toEqual(['t1']);
    expect(ws.useWorkspace.getState().notice).toEqual({ tone: 'info', text: 'The view is being pinned. A pinned view cannot open live matches: return to live, then open this one.' });
    pinWrite.release();
    await pin;
    expect(ws.useWorkspace.getState().notice).toBeNull();
    expect(server.s.requests.filter((r) => r.path.endsWith('/evaluate'))).toHaveLength(0);
  });
});

describe('return to live', { timeout: 30_000 }, () => {
  it('reports a failure instead of leaving an unhandled rejection', async () => {
    let offline = false;
    const server = fakeServer({
      route: (r) => {
        if (offline && r.method === 'PATCH') throw new TypeError('Failed to fetch');
        return undefined;
      },
    });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    await ws.pinView();
    expect(ws.useWorkspace.getState().pinned).not.toBeNull();

    offline = true;
    await expect(ws.returnToLive()).resolves.toBeUndefined();
    const st = ws.useWorkspace.getState();
    expect(st.notice).toEqual({ tone: 'error', text: 'Could not return to live: the server could not be reached.' });
    expect(st.pinned).not.toBeNull();

    offline = false;
    await ws.returnToLive();
    expect(ws.useWorkspace.getState().pinned).toBeNull();
    expect(server.s.inv!.view).toMatchObject({ seriesKey: K1, dataMode: 'live', snapshotId: null });
  });
});

describe('rule runs', { timeout: 30_000 }, () => {
  it('on more bars than a snapshot holds, searches the newest bars that fit with their warm-up, and says so', async () => {
    const server = fakeServer({ route: (r) => (r.path.endsWith('/evaluate') ? evaluated() : undefined) });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 5200), 'r1');

    const result = await ws.runRule(); // default draft: crosses its 20-bar average, all loaded bars
    const context = captures(server.s)[0]!.body!.context as Record<string, { fromBarId: string; toBarId: string } | null>;
    // The newest 4,998 of 5,200 are indexes 202..5199 (two bars of slack); the 20-bar warm-up takes 202..221, so the
    // search is 222..5199.
    expect(context.searchRange).toEqual({ fromBarId: `${K1}:222`, toBarId: `${K1}:5199` });
    expect(context.warmupRange).toEqual({ fromBarId: `${K1}:202`, toBarId: `${K1}:221` });
    expect(result?.searchLimit).toEqual({ searched: 4978, requested: 5200 });
    expect(result?.phase).toBe('verified');
  });

  it('waits out a busy engine (retryable 429) for its Retry-After, then verifies', async () => {
    let calls = 0;
    const server = fakeServer({
      route: (r) => {
        if (!r.path.endsWith('/evaluate')) return undefined;
        calls += 1;
        return calls === 1 ? failure(429, 'RATE_LIMITED', 'The engine is busy with other requests; retry in 2 s.', { retryable: true, retryAfter: 2 }) : evaluated(1);
      },
    });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');
    vi.useFakeTimers();

    const run = ws.runRule();
    // The 429 is answered and the retry is scheduled. (Each check of `until` moves fake time on by 5 ms, so the
    // steps below stay well clear of the 2 s boundary.)
    await until(() => {
      expect(calls).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
    });
    expect(ws.useWorkspace.getState().result?.phase).toBe('verifying');
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await run;
    expect(calls).toBe(2);
    expect(result).toMatchObject({ phase: 'verified', error: null });
  });

  it("fails at once with the server's sentence when a per-session cap is reached (429, not retryable)", async () => {
    const cap = 'Evaluation limit reached for this session (500 stored). Earlier results stay readable, and repeating one of them still works.';
    const server = fakeServer({ route: (r) => (r.path.endsWith('/evaluate') ? failure(429, 'RATE_LIMITED', cap, { retryable: false }) : undefined) });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');

    const result = await ws.runRule();
    expect(result).toBeNull();
    expect(ws.useWorkspace.getState().result).toMatchObject({ phase: 'failed', error: cap });
    expect(server.s.requests.filter((r) => r.path.endsWith('/evaluate'))).toHaveLength(1);
  });

  it("shows the storage limit's 422 as the server words it", async () => {
    const full = 'This server has reached its storage limit, so new snapshots are paused. Everything already saved stays readable.';
    const server = fakeServer({ route: (r) => (captures({ requests: [r] }).length ? failure(422, 'UNSUPPORTED_OPERATION', full) : undefined) });
    const { ws } = await loadWorkspace(server);
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 30), 'r1');

    await ws.runRule();
    expect(ws.useWorkspace.getState().result).toMatchObject({ phase: 'failed', error: full });
  });
});

describe('older history', { timeout: 30_000 }, () => {
  it('stops asking when the server no longer holds the bars before ours', async () => {
    const server = fakeServer({ route: (r) => (r.path.startsWith('/api/v1/series') ? failure(422, 'UNSUPPORTED_OPERATION', 'beforeBarId is not in the retained history.') : undefined) });
    const { ws } = await loadWorkspace(server);
    const store = ws.storeFor(K1);
    store.applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    await ws.loadOlder();
    expect(store.historyExhausted).toBe(true);
  });

  it('waits before retrying after a transient failure', async () => {
    // The server marks UPSTREAM_UNAVAILABLE retryable unless it says otherwise.
    const server = fakeServer({ route: (r) => (r.path.startsWith('/api/v1/series') ? failure(503, 'UPSTREAM_UNAVAILABLE', 'Twelve Data did not answer.', { retryable: true }) : undefined) });
    const { ws } = await loadWorkspace(server);
    const store = ws.storeFor(K1);
    store.applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    await ws.loadOlder();
    await ws.loadOlder();
    expect(store.historyExhausted).toBe(false);
    expect(server.s.requests.filter((r) => r.path.startsWith('/api/v1/series'))).toHaveLength(1);
  });

  it("after a retryable 429 says why and waits the server's Retry-After before asking again", async () => {
    const limit = "Loading new series or older history uses this server's shared Twelve Data credits: at most 10 loads per minute per session. Series already loaded still work.";
    const server = fakeServer({ route: (r) => (r.path.startsWith('/api/v1/series') ? failure(429, 'RATE_LIMITED', limit, { retryable: true, retryAfter: 40 }) : undefined) });
    const { ws } = await loadWorkspace(server);
    const store = ws.storeFor(K1);
    store.applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    vi.useFakeTimers();
    const series = () => server.s.requests.filter((r) => r.path.startsWith('/api/v1/series'));

    await ws.loadOlder();
    expect(ws.useWorkspace.getState().notice).toEqual({ tone: 'info', text: `Older bars were not loaded. ${limit}` });
    expect(store.historyExhausted).toBe(false);
    vi.advanceTimersByTime(39_000);
    await ws.loadOlder();
    expect(series()).toHaveLength(1);
    vi.advanceTimersByTime(1_001);
    await ws.loadOlder();
    expect(series()).toHaveLength(2);
  });

  it('stops asking when the symbol is not available with this Twelve Data key (503, not retryable)', async () => {
    const server = fakeServer({ route: (r) => (r.path.startsWith('/api/v1/series') ? failure(503, 'UPSTREAM_UNAVAILABLE', 'Not available with this Twelve Data key: plan', { retryable: false }) : undefined) });
    const { ws } = await loadWorkspace(server);
    const store = ws.storeFor(K1);
    store.applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    await ws.loadOlder();
    expect(store.historyExhausted).toBe(true);
  });

  it('after a 429 that is not retryable stops asking', async () => {
    const server = fakeServer({ route: (r) => (r.path.startsWith('/api/v1/series') ? failure(429, 'RATE_LIMITED', 'Daily history limit reached for this session.', { retryable: false }) : undefined) });
    const { ws } = await loadWorkspace(server);
    const store = ws.storeFor(K1);
    store.applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    await ws.loadOlder();
    expect(store.historyExhausted).toBe(true);
    expect(ws.useWorkspace.getState().notice?.text).toBe('Older bars were not loaded. Daily history limit reached for this session.');
  });
});

describe('opening a series', { timeout: 30_000 }, () => {
  async function streamed() {
    const { ws, sockets } = await loadWorkspace(fakeServer());
    const socket = sockets[0]!;
    let seq = 0;
    const deliver = (m: Json) => socket.onmessage?.({ data: JSON.stringify({ protocolVersion: 1, connectionId: 'c1', seq: ++seq, seriesKey: null, baseRevision: null, nextRevision: null, ...m }) });
    deliver({ type: 'hello', payload: { heartbeatIntervalMs: 600_000, maxSubscriptions: 5 } });
    const subscribe = socket.sent.find((m) => m.type === 'subscribe')!;
    return { ws, deliver, subscribe };
  }

  it("says why the chart stays empty when the server refuses the series, in the server's words", async () => {
    const { ws, deliver, subscribe } = await streamed();
    expect(subscribe.payload).toEqual({ seriesKeys: [K1] });
    const refusal = "Opening new series uses this server's shared Twelve Data credits: at most 10 per minute per session.";
    deliver({ type: 'error', payload: { requestId: subscribe.requestId, code: 'RATE_LIMITED', message: refusal } });
    expect(ws.useWorkspace.getState().notice).toEqual({ tone: 'error', text: `This series could not be opened. ${refusal} Trace asks again in about a minute.` });
  });

  it('a refusal naming the series on screen shows its message, and the notice goes once the series opens', async () => {
    const { ws, deliver, subscribe } = await streamed();
    const refusal = 'Too many new series right now; try again in a minute.';
    deliver({ type: 'error', seriesKey: K1, payload: { requestId: subscribe.requestId, code: 'RATE_LIMITED', message: refusal } });
    expect(ws.useWorkspace.getState().notice?.text).toBe(`This series could not be opened. ${refusal} Trace asks again in about a minute.`);
    // A refusal naming another series is not about the chart on screen.
    ws.dismissNotice();
    deliver({ type: 'error', seriesKey: K5, payload: { requestId: subscribe.requestId, code: 'RATE_LIMITED', message: refusal } });
    expect(ws.useWorkspace.getState().notice).toBeNull();
    deliver({ type: 'error', seriesKey: K1, payload: { requestId: subscribe.requestId, code: 'NOT_FOUND', message: `Unknown series ${K1}.` } });
    expect(ws.useWorkspace.getState().notice?.text).toBe(`This series could not be opened. Unknown series ${K1}.`);
    deliver({ type: 'feed.status', seriesKey: K1, baseRevision: 'r0', nextRevision: 'r0', payload: { state: 'live', detail: null } });
    expect(ws.useWorkspace.getState().notice).toBeNull();
  });
});

describe('fact chips', { timeout: 30_000 }, () => {
  it('say why nothing is highlighted instead of doing nothing', async () => {
    const { ws } = await loadWorkspace(fakeServer());
    ws.storeFor(K1).applySnapshot(identity('1min'), bars(K1, 3), 'r1');
    expect(ws.focusBars([`${K5}:1`], K5)).toBe('other_series');
    expect(ws.focusBars([`${K1}:99`], K1)).toBe('not_on_chart');
    expect(ws.focusBars([`${K1}:1`], K1)).toBe('shown');
  });
});

describe('rule line, counts and parity', { timeout: 30_000 }, () => {
  const evidenceFor = (ids: string[]) => ids.map((id, i) => ({ id: `evd_${i}`, inputBarIds: ['x', id] }));
  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

  it('keeps the drawn average on the shown crossing result until the edited rule runs', async () => {
    const { ws } = await loadWorkspace(fakeServer());
    const result = { runId: 'r', seriesKey: K1, query: { kind: 'sma_cross', period: 20, direction: 'up' }, evidence: [] } as never;
    ws.useWorkspace.setState({ seriesKey: K1, result });
    ws.setDraft({ period: 50 });
    expect(ws.useWorkspace.getState().draft.period).toBe(50);
    expect(ws.ruleLinePeriod()).toBe(20);
    ws.useWorkspace.setState({ result: null });
    expect(ws.ruleLinePeriod()).toBe(50);
    // A result of another family or another series does not hold the line.
    ws.useWorkspace.setState({ result: { ...(result as object), query: { kind: 'return', intervals: 5, direction: 'up', thresholdPct: '1' } } as never });
    expect(ws.ruleLinePeriod()).toBe(50);
    ws.useWorkspace.setState({ result: { ...(result as object), seriesKey: K5 } as never });
    expect(ws.ruleLinePeriod()).toBe(50);
  });

  it('counts verified matches from the server summary, not from the capped list', async () => {
    const { ws } = await loadWorkspace(fakeServer());
    const r = { evidence: evidenceFor(ids('b', 1000)), evaluation: { summary: { matches: 1500 } } } as never;
    expect(ws.verifiedMatchCount(r)).toBe(1500);
    expect(ws.verifiedMatchCount({ evidence: evidenceFor(ids('b', 7)), evaluation: null } as never)).toBe(7);
  });

  it('does not claim the engines disagree when the only difference is the 1,000-match list cap', async () => {
    const { ws } = await loadWorkspace(fakeServer());
    const base = { phase: 'verified', capturedNewer: false };
    const partial = (previewIds: string[], listed: string[], total: number) =>
      ws.parityNoteFor({ ...base, preview: { matchBarIds: previewIds }, evidence: evidenceFor(listed), evaluation: { summary: { matches: total } } } as never);

    // 1,500 matches, 1,000 listed, all listed ones found by the preview: agreement.
    expect(partial(ids('b', 1500), ids('b', 1000), 1500)).toBeNull();
    // The preview found 1,400 against a verified 1,500: a real difference, reported with the true totals.
    expect(partial(ids('b', 1400), ids('b', 1000), 1500)).toBe('The instant preview found 1400 and the verified check found 1500. Showing the verified result.');
    // Same totals, but a listed match the preview did not find.
    expect(partial(ids('b', 1500), [...ids('b', 999), 'zz'], 1500)).toBe('The instant preview found 1500 and the verified check found 1500. Showing the verified result.');
    // A complete list must match the preview exactly.
    expect(partial(['a', 'b'], ['a', 'b'], 2)).toBeNull();
    expect(partial(['a', 'b', 'c'], ['a', 'b'], 2)).toBe('The instant preview found 3 and the verified check found 2. Showing the verified result.');
  });
});
