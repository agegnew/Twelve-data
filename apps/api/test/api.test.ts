import { emptyView, type Evidence, type QueryEvaluationResponse, type Snapshot } from '@trace/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import type { MarketRegistry } from '../src/market/registry.ts';

// Integration tests through app.inject: a loaded machine (parallel suites) can exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = 'http://localhost:5173';
let app: FastifyInstance;
let market: MarketRegistry;

interface Client {
  cookie: string;
  csrf: string;
}

async function newClient(): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  expect(res.statusCode).toBe(201);
  const cookie = String(res.headers['set-cookie']).split(';')[0]!;
  return { cookie, csrf: res.json().csrfToken };
}

function call(c: Client, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  return app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });
}

async function newInvestigation(c: Client) {
  const res = await call(c, 'POST', '/api/v1/investigations', { title: 'Test', view: emptyView(SYNTHETIC_IDENTITY.seriesKey) });
  expect(res.statusCode).toBe(201);
  return res.json().investigation as { id: string; viewRevision: number };
}

async function capture(c: Client, invId: string, viewRevision: number, extra: Record<string, unknown> = {}) {
  const buf = market.get(SYNTHETIC_IDENTITY.seriesKey)!;
  const bars = buf.current();
  const first = bars[bars.length - 300]!.id;
  const last = bars[bars.length - 1]!.id;
  return call(c, 'POST', `/api/v1/investigations/${invId}/snapshots`, {
    expectedViewRevision: viewRevision,
    seriesKey: SYNTHETIC_IDENTITY.seriesKey,
    requestedDataRevision: buf.revision,
    allowNewerRevision: false,
    context: { visibleRange: { fromBarId: first, toBarId: last }, selectedRange: null, searchRange: { fromBarId: first, toBarId: last }, warmupRange: null },
    policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
    cutoffAt: null,
    ...extra,
  });
}

beforeAll(async () => {
  const config = loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' });
  const built = await buildApp(config);
  app = built.app;
  market = built.market;
  await app.ready();
}, 30_000);
afterAll(async () => {
  await app.close();
}, 30_000);

describe('session and transport checks', () => {
  it('health endpoints answer', async () => {
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await app.inject('/readyz')).json().status).toBe('ok');
  });

  it('reads require a session; mutations require the CSRF token and an allowed origin (TC-021)', async () => {
    expect((await app.inject('/api/v1/instruments')).statusCode).toBe(401);
    const c = await newClient();
    expect((await call(c, 'GET', '/api/v1/instruments')).statusCode).toBe(200);
    const noCsrf = await app.inject({ method: 'POST', url: '/api/v1/investigations', headers: { cookie: c.cookie, origin: ORIGIN }, payload: { title: 'x', view: emptyView(null) } });
    expect(noCsrf.statusCode).toBe(403);
    const badOrigin = await app.inject({ method: 'POST', url: '/api/v1/investigations', headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: 'https://evil.example' }, payload: { title: 'x', view: emptyView(null) } });
    expect(badOrigin.statusCode).toBe(403);
  });

  it('rejects malformed input with field details', async () => {
    const c = await newClient();
    const res = await call(c, 'POST', '/api/v1/investigations', { title: '', view: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_REQUEST');
    expect(res.json().error.details.length).toBeGreaterThan(0);
  });
});

describe('series history', () => {
  it('returns normalized bars, newest page by default, paging backwards', async () => {
    const c = await newClient();
    const res = await call(c, 'GET', `/api/v1/series?seriesKey=${SYNTHETIC_IDENTITY.seriesKey}&limit=100`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.series.provider).toBe('synthetic_fixture');
    expect(body.bars).toHaveLength(100);
    const older = await call(c, 'GET', `/api/v1/series?seriesKey=${SYNTHETIC_IDENTITY.seriesKey}&limit=50&beforeBarId=${body.bars[0].id}`);
    expect(older.json().bars).toHaveLength(50);
    expect(older.json().bars[49].id < body.bars[0].id || older.json().bars[49].time.timestamp < body.bars[0].time.timestamp).toBe(true);
  });
});

describe('investigations: optimistic concurrency (TC-013)', () => {
  it('a stale expectedViewRevision is a 409 with the current revision and no change', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const view = { ...emptyView(SYNTHETIC_IDENTITY.seriesKey), query: { kind: 'sma_cross', period: 20, direction: 'up' } };
    const ok = await call(c, 'PATCH', `/api/v1/investigations/${inv.id}`, { expectedViewRevision: 0, view });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().investigation.viewRevision).toBe(1);
    const stale = await call(c, 'PATCH', `/api/v1/investigations/${inv.id}`, { expectedViewRevision: 0, view: { ...view, followLatest: false } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('STALE_VIEW_REVISION');
    expect(stale.json().error.currentViewRevision).toBe(1);
    const cur = await call(c, 'GET', `/api/v1/investigations/${inv.id}`);
    expect(cur.json().investigation.view.followLatest).toBe(true);
  });

  it('unbuilt modes answer FEATURE_NOT_ENABLED instead of pretending', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const res = await call(c, 'PATCH', `/api/v1/investigations/${inv.id}`, { expectedViewRevision: 0, view: { ...emptyView(SYNTHETIC_IDENTITY.seriesKey), dataMode: 'replay' } });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('FEATURE_NOT_ENABLED');
  });
});

describe('snapshots and evaluation', () => {
  it('captures an exact revision, evaluates, and serves evidence bound to the snapshot', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const cap = await capture(c, inv.id, 0);
    expect(cap.statusCode).toBe(201);
    const snap = cap.json().snapshot as Snapshot;
    expect(cap.json().capturedNewerRevision).toBe(false);
    expect(snap.barCount).toBe(300);
    expect(snap.contentHash).toMatch(/^[a-f0-9]{64}$/);

    // Later live changes do not alter the frozen payload (TC-010).
    const buf = market.get(SYNTHETIC_IDENTITY.seriesKey)!;
    const lastBar = buf.last()!;
    buf.upsert([{ ...lastBar, close: lastBar.high }], 'correction');
    const read = await call(c, 'GET', `/api/v1/snapshots/${snap.id}?limit=5000`);
    expect(read.statusCode).toBe(200);
    expect(read.json().bars).toHaveLength(300);
    expect(read.json().bars[299].close).toBe(lastBar.close);

    const bars = read.json().bars as Array<{ id: string }>;
    const ev = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, {
      kind: 'query',
      query: { kind: 'sma_cross', period: 20, direction: 'up' },
      scope: { fromBarId: bars[0]!.id, toBarId: bars[299]!.id },
    });
    expect(ev.statusCode).toBe(200);
    const body = ev.json() as QueryEvaluationResponse;
    expect(body.snapshotId).toBe(snap.id);
    expect(body.queryHash).toMatch(/^[a-f0-9]{64}$/);
    // First 20 endpoints lack warm-up inside the snapshot; the last bar is still forming -> partial, not complete.
    expect(body.status).toBe('partial');
    expect(body.summary!.insufficient).toBeGreaterThanOrEqual(20);
    expect(body.summary!.evaluated + body.summary!.insufficient + body.summary!.unavailable).toBe(300);
    for (const e of body.evidence) {
      expect(e.status).toBe('match');
      expect(e.inputBarIds).toHaveLength(21);
      expect(body.matches).toContain(e.id);
    }
    // Deterministic: the same request returns the same stored evaluation and facts.
    const again = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, {
      kind: 'query',
      query: { kind: 'sma_cross', period: 20, direction: 'up' },
      scope: { fromBarId: bars[0]!.id, toBarId: bars[299]!.id },
    });
    expect(again.json().evaluationId).toBe(body.evaluationId);
    expect(again.json().evidence).toEqual(body.evidence);

    if (body.evidence[0]) {
      const one = await call(c, 'GET', `/api/v1/evidence/${body.evidence[0].id}`);
      expect(one.json().evidence).toEqual(body.evidence[0]);
    }
    const reread = await call(c, 'GET', `/api/v1/evaluations/${body.evaluationId}`);
    expect(reread.json().queryHash).toBe(body.queryHash);
    expect(reread.json().requestId).not.toBe(body.requestId);
  });

  it('an unretained data revision is STALE_DATA_REVISION unless a newer capture is explicitly allowed', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const stale = await capture(c, inv.id, 0, { requestedDataRevision: 'drv_gone_1' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('STALE_DATA_REVISION');
    const newer = await capture(c, inv.id, 0, { requestedDataRevision: 'drv_gone_1', allowNewerRevision: true });
    expect(newer.statusCode).toBe(201);
    expect(newer.json().capturedNewerRevision).toBe(true);
  });

  it('capture checks the view revision', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const res = await capture(c, inv.id, 5);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('STALE_VIEW_REVISION');
  });

  it('all three rule families and next_close are enabled; claim, sensitivity and comparison are refused honestly', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const snap = (await capture(c, inv.id, 0)).json().snapshot as Snapshot;
    const scope = snap.context.searchRange!;
    const evaluate = (body: unknown) => call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, body);

    const ret = await evaluate({ kind: 'query', query: { kind: 'return', intervals: 5, direction: 'up', thresholdPct: '3' }, scope });
    expect(ret.statusCode).toBe(200);
    expect(ret.json().operation).toBe('query');
    for (const e of ret.json().evidence as Evidence[]) {
      expect(e.formulaId).toBe('return_up_v1');
      expect(e.inputBarIds).toHaveLength(6);
      expect(e.result?.unit).toBe('%');
    }
    const ph = await evaluate({ kind: 'query', query: { kind: 'prior_high_break', lookback: 20 }, scope });
    expect(ph.statusCode).toBe(200);
    for (const e of ph.json().evidence as Evidence[]) expect(e.formulaId).toBe('prior_high_break_v1');

    // A next_close body without its fields is a validation error, not "not enabled".
    const nc = await evaluate({ kind: 'next_close' });
    expect(nc.statusCode).toBe(400);
    expect(nc.json().error.code).toBe('INVALID_REQUEST');

    for (const kind of ['claim', 'sensitivity', 'comparison']) {
      const res = await evaluate({ kind });
      expect(res.statusCode, kind).toBe(422);
      expect(res.json().error.code).toBe('FEATURE_NOT_ENABLED');
    }
  });
});

describe('session isolation (TC-012)', () => {
  it('another session cannot read or mutate private resources', async () => {
    const a = await newClient();
    const b = await newClient();
    const inv = await newInvestigation(a);
    const snap = (await capture(a, inv.id, 0)).json().snapshot as Snapshot;
    expect((await call(b, 'GET', `/api/v1/investigations/${inv.id}`)).statusCode).toBe(404);
    expect((await call(b, 'GET', `/api/v1/snapshots/${snap.id}`)).statusCode).toBe(404);
    expect((await call(b, 'PATCH', `/api/v1/investigations/${inv.id}`, { expectedViewRevision: 0, view: emptyView(null) })).statusCode).toBe(404);
    expect((await call(b, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, { kind: 'query', query: { kind: 'sma_cross', period: 20, direction: 'up' }, scope: snap.context.searchRange })).statusCode).toBe(404);
    // A view cannot reference another session's snapshot.
    const own = await newInvestigation(b);
    const steal = await call(b, 'PATCH', `/api/v1/investigations/${own.id}`, { expectedViewRevision: 0, view: { ...emptyView(SYNTHETIC_IDENTITY.seriesKey), dataMode: 'snapshot', snapshotId: snap.id } });
    expect(steal.statusCode).toBe(404);
  });
});
