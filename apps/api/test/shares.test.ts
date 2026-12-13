import { emptyView, type Snapshot } from '@trace/contracts';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';

// Integration tests through app.inject: a loaded machine (parallel suites) can exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = 'http://localhost:5173';
const KEY = SYNTHETIC_IDENTITY.seriesKey;
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

let app: FastifyInstance;
let market: MarketRegistry;
let db: Db;

beforeAll(async () => {
  const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' }));
  app = built.app;
  market = built.market;
  db = built.db;
  await app.ready();
}, 30_000);
afterAll(async () => {
  await app.close();
}, 30_000);

interface Client {
  cookie: string;
  csrf: string;
}
async function newClient(): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken };
}
const call = (c: Client, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });
const bearer = (token: string, url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

async function investigationWithSnapshot(c: Client, offset = 300) {
  const inv = (await call(c, 'POST', '/api/v1/investigations', { title: 'BTC crossings', view: emptyView(KEY) })).json().investigation as { id: string };
  const buf = market.get(KEY)!;
  const bars = buf.current();
  const range = { fromBarId: bars[bars.length - offset]!.id, toBarId: bars[bars.length - 1]!.id };
  const snap = (
    await call(c, 'POST', `/api/v1/investigations/${inv.id}/snapshots`, {
      expectedViewRevision: 0,
      seriesKey: KEY,
      requestedDataRevision: buf.revision,
      allowNewerRevision: true,
      context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null },
      policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
      cutoffAt: null,
    })
  ).json().snapshot as Snapshot;
  return { inv, snap, range };
}

async function evaluate(c: Client, snapshotId: string, range: { fromBarId: string; toBarId: string }) {
  const res = await call(c, 'POST', `/api/v1/snapshots/${snapshotId}/evaluate`, { kind: 'query', query: { kind: 'sma_cross', period: 5, direction: 'up' }, scope: range });
  expect(res.statusCode).toBe(200);
  return res.json() as { evaluationId: string; evidence: Array<{ id: string }> };
}

async function share(c: Client, invId: string, snapshotId: string, extra: Record<string, unknown> = {}) {
  return call(c, 'POST', `/api/v1/investigations/${invId}/shares`, { target: 'snapshot', snapshotId, ...extra });
}

describe('creating share links', () => {
  it('returns a one-time token and a fragment URL, and stores only its hash', async () => {
    const c = await newClient();
    const { inv, snap } = await investigationWithSnapshot(c);
    const before = Date.now();
    const res = await share(c, inv.id, snap.id);
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.token).toMatch(/^tsh_[A-Za-z0-9_-]{40,}$/);
    expect(body.url).toBe(`${ORIGIN}/s#${body.token}`);
    expect(body.target).toEqual({ kind: 'snapshot', snapshotId: snap.id });
    const ttl = Date.parse(body.expiresAt) - before;
    expect(ttl).toBeGreaterThan(86_390_000);
    expect(ttl).toBeLessThanOrEqual(86_400_000 + 1000);
    const row = db.prepare('SELECT * FROM share_capabilities WHERE id = ?').get(body.shareId) as Record<string, unknown>;
    expect(row.token_hash).toBe(sha256(body.token));
    expect(JSON.stringify(row)).not.toContain(body.token);
    expect(row).toMatchObject({ target_kind: 'snapshot', snapshot_id: snap.id, revoked_at: null });
  });

  it('accepts the docs-pack request shape and enforces 60 s..7 d expiry', async () => {
    const c = await newClient();
    const { inv, snap } = await investigationWithSnapshot(c);
    const docsShape = await call(c, 'POST', `/api/v1/investigations/${inv.id}/shares`, { expectedViewRevision: 0, target: { kind: 'snapshot', snapshotId: snap.id }, expiresInSeconds: 60 });
    expect(docsShape.statusCode).toBe(201);
    expect((await share(c, inv.id, snap.id, { expiresInSeconds: 59 })).statusCode).toBe(400);
    expect((await share(c, inv.id, snap.id, { expiresInSeconds: 604_801 })).statusCode).toBe(400);
    expect((await share(c, inv.id, snap.id, { expiresInSeconds: 604_800 })).statusCode).toBe(201);
    const planned = await call(c, 'POST', `/api/v1/investigations/${inv.id}/shares`, { target: { kind: 'investigation_version', investigationId: inv.id, viewRevision: 0 }, expiresInSeconds: 60 });
    expect(planned.statusCode).toBe(422);
    expect(planned.json().error.code).toBe('FEATURE_NOT_ENABLED');
  });

  it('only the owner can share, only a snapshot of that investigation, and only with CSRF', async () => {
    const owner = await newClient();
    const other = await newClient();
    const a = await investigationWithSnapshot(owner);
    const b = await investigationWithSnapshot(owner);
    expect((await share(owner, a.inv.id, b.snap.id)).statusCode).toBe(404);
    expect((await share(other, a.inv.id, a.snap.id)).statusCode).toBe(404);
    const noCsrf = await app.inject({ method: 'POST', url: `/api/v1/investigations/${a.inv.id}/shares`, headers: { cookie: owner.cookie, origin: ORIGIN }, payload: { target: 'snapshot', snapshotId: a.snap.id } });
    expect(noCsrf.statusCode).toBe(403);
    const anonymous = await app.inject({ method: 'POST', url: `/api/v1/investigations/${a.inv.id}/shares`, payload: { target: 'snapshot', snapshotId: a.snap.id } });
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('reading with a share token', () => {
  it('grants GET access to the snapshot, its bars, evaluations, evidence and description only', async () => {
    const c = await newClient();
    const { inv, snap, range } = await investigationWithSnapshot(c);
    const ev = await evaluate(c, snap.id, range);
    const other = await investigationWithSnapshot(c, 200);
    const otherEv = await evaluate(c, other.snap.id, other.range);
    const token = (await share(c, inv.id, snap.id)).json().token as string;

    const page = await bearer(token, `/api/v1/snapshots/${snap.id}?limit=100`);
    expect(page.statusCode).toBe(200);
    expect(page.json().snapshot.contentHash).toBe(snap.contentHash);
    expect(page.json().bars).toHaveLength(100);
    const next = await bearer(token, `/api/v1/snapshots/${snap.id}?limit=100&cursor=${page.json().nextCursor}`);
    expect(next.json().bars[0].id).not.toBe(page.json().bars[0].id);

    expect((await bearer(token, `/api/v1/evaluations/${ev.evaluationId}`)).statusCode).toBe(200);
    expect(ev.evidence.length).toBeGreaterThan(0);
    expect((await bearer(token, `/api/v1/evidence/${ev.evidence[0]!.id}`)).statusCode).toBe(200);
    const described = await bearer(token, `/api/v1/snapshots/${snap.id}/describe?format=text`);
    expect(described.statusCode).toBe(200);
    expect(described.body).toContain(snap.contentHash);

    const resolved = await bearer(token, '/api/v1/shares/resolve');
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({ snapshotId: snap.id, investigationTitle: 'BTC crossings', contentHash: snap.contentHash, readOnly: true, series: { seriesKey: KEY } });

    // Same owner, different objects: invisible through this share (non-disclosing 404).
    expect((await bearer(token, `/api/v1/snapshots/${other.snap.id}`)).statusCode).toBe(404);
    expect((await bearer(token, `/api/v1/snapshots/${other.snap.id}/describe`)).statusCode).toBe(404);
    expect((await bearer(token, `/api/v1/evaluations/${otherEv.evaluationId}`)).statusCode).toBe(404);
    expect((await bearer(token, `/api/v1/evidence/${otherEv.evidence[0]!.id}`)).statusCode).toBe(404);
    // Investigations and every mutation stay cookie-only.
    expect((await bearer(token, `/api/v1/investigations/${inv.id}`)).statusCode).toBe(401);
    const mutate = await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/evaluate`, headers: { authorization: `Bearer ${token}` }, payload: { kind: 'query', query: { kind: 'sma_cross', period: 5, direction: 'up' }, scope: range } });
    expect(mutate.statusCode).toBe(401);
  });

  it('a viewer with their own session uses the token on share routes and the cookie elsewhere', async () => {
    const owner = await newClient();
    const viewer = await newClient();
    const { inv, snap } = await investigationWithSnapshot(owner);
    const token = (await share(owner, inv.id, snap.id)).json().token as string;
    const headers = { cookie: viewer.cookie, authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: `/api/v1/snapshots/${snap.id}`, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/instruments', headers })).statusCode).toBe(200);
    expect((await call(viewer, 'GET', `/api/v1/snapshots/${snap.id}`)).statusCode).toBe(404);
  });

  it('expired, revoked and unknown tokens fail on every path', async () => {
    const c = await newClient();
    const { inv, snap } = await investigationWithSnapshot(c);
    const expired = (await share(c, inv.id, snap.id)).json() as { token: string; shareId: string };
    const revoked = (await share(c, inv.id, snap.id)).json() as { token: string; shareId: string };
    db.prepare('UPDATE share_capabilities SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), expired.shareId);

    const other = await newClient();
    expect((await call(other, 'DELETE', `/api/v1/shares/${revoked.shareId}`)).statusCode).toBe(404);
    expect((await call(c, 'DELETE', `/api/v1/shares/${revoked.shareId}`)).statusCode).toBe(204);
    expect((await call(c, 'DELETE', `/api/v1/shares/${revoked.shareId}`)).statusCode).toBe(204);

    for (const token of [expired.token, revoked.token, 'tsh_unknown-token-value']) {
      for (const url of [`/api/v1/snapshots/${snap.id}`, `/api/v1/snapshots/${snap.id}/describe`, '/api/v1/shares/resolve']) {
        const res = await bearer(token, url);
        expect(res.statusCode, `${url}`).toBe(401);
        expect(res.json().error.code).toBe('AUTH_REQUIRED');
      }
      const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      expect(mcp.statusCode).toBe(401);
    }
    expect((await bearer('tsh_x', '/api/v1/shares/resolve')).statusCode).toBe(401);
    expect((await app.inject('/api/v1/shares/resolve')).statusCode).toBe(401);
  });

  it('ignores Bearer tokens that are not share tokens (cookie rules apply)', async () => {
    const c = await newClient();
    const { snap } = await investigationWithSnapshot(c);
    const res = await app.inject({ method: 'GET', url: `/api/v1/snapshots/${snap.id}`, headers: { cookie: c.cookie, authorization: 'Bearer something-else' } });
    expect(res.statusCode).toBe(200);
  });
});

describe('share-link traffic never spends the owner’s rate limits', () => {
  it('a link holder is limited per link and address while the owner keeps reading', async () => {
    const owner = await newClient();
    const { inv, snap } = await investigationWithSnapshot(owner, 50);
    const token = (await share(owner, inv.id, snap.id)).json().token as string;
    const fromAddress = (ip: string, url: string) => app.inject({ method: 'GET', url, remoteAddress: ip, headers: { authorization: `Bearer ${token}` } });

    // 120 share reads per minute per (link, address); the 121st from that address is refused.
    for (let i = 0; i < 120; i++) expect((await fromAddress('203.0.113.7', `/api/v1/snapshots/${snap.id}?limit=1`)).statusCode).toBe(200);
    const limited = await fromAddress('203.0.113.7', `/api/v1/snapshots/${snap.id}?limit=1`);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    // Other holders of the same link, at other addresses, still read, up to 600 per minute for the whole link.
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4']) {
      for (let i = 0; i < 120; i++) expect((await fromAddress(ip, `/api/v1/snapshots/${snap.id}?limit=1`)).statusCode).toBe(200);
    }
    expect((await fromAddress('198.51.100.5', `/api/v1/snapshots/${snap.id}?limit=1`)).statusCode).toBe(429);
    // 600 link reads equal the owner's whole per-minute budget, yet the owner's session was never charged.
    expect((await call(owner, 'GET', `/api/v1/investigations/${inv.id}`)).statusCode).toBe(200);
    expect((await call(owner, 'GET', `/api/v1/snapshots/${snap.id}?limit=1`)).statusCode).toBe(200);
    expect((await call(owner, 'GET', `/api/v1/snapshots/${snap.id}/describe?compact=true`)).statusCode).toBe(200);
    // ~720 sequential injected requests: a loaded machine needs time (the limits are window counts, not timings).
  }, 30_000);

  it('describe through a link has its own per-address budget (60 per minute), separate from the owner', async () => {
    const owner = await newClient();
    const { inv, snap } = await investigationWithSnapshot(owner, 30);
    const token = (await share(owner, inv.id, snap.id)).json().token as string;
    const describe = (ip: string) => app.inject({ method: 'GET', url: `/api/v1/snapshots/${snap.id}/describe?compact=true`, remoteAddress: ip, headers: { authorization: `Bearer ${token}` } });
    for (let i = 0; i < 60; i++) expect((await describe('203.0.113.8')).statusCode).toBe(200);
    expect((await describe('203.0.113.8')).statusCode).toBe(429);
    expect((await describe('198.51.100.10')).statusCode).toBe(200);
    expect((await call(owner, 'GET', `/api/v1/snapshots/${snap.id}/describe?compact=true`)).statusCode).toBe(200);
  });
});
