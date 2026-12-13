import { emptyView, type Snapshot } from '@trace/contracts';
import { findEchoes } from '@trace/engine';
import DecimalBase from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { EngineGate } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';

// Integration tests through app.inject: a loaded machine (parallel suites) can exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const Dx = DecimalBase.clone({ precision: 40, rounding: DecimalBase.ROUND_HALF_EVEN, toExpNeg: -60, toExpPos: 60 });
const ORIGIN = 'http://localhost:5173';
const KEY = SYNTHETIC_IDENTITY.seriesKey;
const testConfig = () => loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' });

let app: FastifyInstance;
let market: MarketRegistry;

beforeAll(async () => {
  // A gate whose clock never moves never fills, so machine load cannot refuse engine work here (the gate has its own tests).
  const built = await buildApp(testConfig(), { engineGate: new EngineGate(500, 1000, () => 0) });
  app = built.app;
  market = built.market;
  await app.ready();
}, 30_000);
afterAll(async () => {
  await app.close();
}, 30_000);

let nextId = 1;
function rpc(method: string, params?: unknown, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    payload: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) }),
  });
}
async function callTool(name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await rpc('tools/call', { name, arguments: args }, headers);
  expect(res.statusCode).toBe(200);
  return res.json().result as { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError: boolean };
}

describe('MCP handshake (Streamable HTTP, stateless)', () => {
  it('initialize echoes a supported protocol version and falls back otherwise', async () => {
    for (const v of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      const res = await rpc('initialize', { protocolVersion: v, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(res.headers['mcp-session-id']).toBeUndefined();
      const body = res.json();
      expect(body.jsonrpc).toBe('2.0');
      expect(body.result.protocolVersion).toBe(v);
      expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });
      expect(body.result.serverInfo.name).toBe('trace');
      expect(body.result.instructions).toContain('insufficient_data');
    }
    const odd = await rpc('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
    expect(odd.json().result.protocolVersion).toBe('2025-06-18');
  });

  it('accepts notifications with 202 and no body; ping returns an empty result', async () => {
    const note = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    expect(note.statusCode).toBe(202);
    expect(note.body).toBe('');
    const ping = await rpc('ping');
    expect(ping.json().result).toEqual({});
  });

  it('lists the six public read-only tools with JSON Schema inputs', async () => {
    const tools = (await rpc('tools/list')).json().result.tools as Array<{ name: string; inputSchema: { type: string }; annotations: { readOnlyHint: boolean } }>;
    expect(tools.map((t) => t.name)).toEqual(['list_instruments', 'describe_chart', 'get_bars', 'evaluate_sma_cross', 'find_echoes', 'next_close_threshold']);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });

  it('answers protocol errors with JSON-RPC error objects', async () => {
    const unknownMethod = await rpc('resources/list');
    expect(unknownMethod.json().error.code).toBe(-32601);
    const badJson = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: '{"jsonrpc":"2.0",' });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
    const batch = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]) });
    expect(batch.statusCode).toBe(400);
    expect(batch.json().error.code).toBe(-32600);
    const noVersion = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ id: 1, method: 'ping' }) });
    expect(noVersion.json().error.code).toBe(-32600);
    const unknownTool = await rpc('tools/call', { name: 'buy_bitcoin', arguments: {} });
    expect(unknownTool.json().error.code).toBe(-32602);
    const badVersion = await rpc('ping', undefined, { 'mcp-protocol-version': '1999-01-01' });
    expect(badVersion.statusCode).toBe(400);
    const okVersion = await rpc('ping', undefined, { 'mcp-protocol-version': '2025-06-18' });
    expect(okVersion.statusCode).toBe(200);
  });

  it('GET and DELETE are 405 with Allow: POST', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.inject({ method, url: '/mcp' });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe('POST');
    }
  });

  it('rejects disallowed browser origins (DNS-rebinding protection) but allows CLI clients without Origin', async () => {
    expect((await rpc('ping', undefined, { origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await rpc('ping', undefined, { origin: ORIGIN })).statusCode).toBe(200);
    expect((await rpc('ping')).statusCode).toBe(200);
  });
});

describe('MCP tools', () => {
  it('list_instruments returns text and structured content', async () => {
    const r = await callTool('list_instruments', {});
    expect(r.isError).toBe(false);
    expect(r.content[0]!.text).toContain('DEMO/USD');
    expect(r.structuredContent!.instruments).toEqual(expect.arrayContaining([expect.objectContaining({ seriesKey: KEY, synthetic: true })]));
    // The second text block is the serialized structured content (backwards compatibility).
    expect(JSON.parse(r.content[1]!.text)).toEqual(r.structuredContent);
  });

  it('describe_chart returns the same description as the HTTP API', async () => {
    const r = await callTool('describe_chart', { seriesKey: KEY, bars: 50, indicators: 'sma:20,ema:10' });
    expect(r.isError).toBe(false);
    const d = r.structuredContent as { bars: unknown[]; contentHash: string; dataRevision: string; indicators: Record<string, unknown>; summary: string };
    expect(d.bars).toHaveLength(50);
    expect(Object.keys(d.indicators).sort()).toEqual(['ema10', 'sma20']);
    const http = (await app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=50&indicators=sma:20,ema:10`)).json();
    expect(http.contentHash).toBe(d.contentHash);
    expect(http.dataRevision).toBe(d.dataRevision);
    expect(r.content[0]!.text).toContain(d.contentHash);
  });

  it('get_bars pages backwards with beforeBarId', async () => {
    const first = (await callTool('get_bars', { symbol: 'DEMO/USD', limit: 10 })).structuredContent as { bars: Array<{ id: string }>; nextBeforeBarId: string };
    expect(first.bars).toHaveLength(10);
    const older = (await callTool('get_bars', { seriesKey: KEY, limit: 5, beforeBarId: first.nextBeforeBarId })).structuredContent as { bars: Array<{ id: string }> };
    expect(older.bars).toHaveLength(5);
    const all = market.get(KEY)!.current();
    const at = all.findIndex((b) => b.id === first.bars[0]!.id);
    expect(older.bars.map((b) => b.id)).toEqual(all.slice(at - 5, at).map((b) => b.id));
  });

  it('find_echoes returns the engine result on the settled bars, labelled as history', async () => {
    const r = await callTool('find_echoes', { seriesKey: KEY, window: 20, horizon: 10 });
    expect(r.isError).toBe(false);
    const d = r.structuredContent as { status: string; window: number; horizon: number; echoes: Array<{ toBarId: string; path: string[] }>; disclaimer: string; queryToBarId: string };
    const settled = market.get(KEY)!.current().filter((b) => b.quality.phase !== 'forming');
    const want = findEchoes(settled, { window: 20, horizon: 10 });
    expect(d.status).toBe(want.status);
    expect(d.echoes.map((e) => e.toBarId)).toEqual(want.echoes.map((e) => e.toBarId));
    expect(d.disclaimer).toBe('History, not a forecast.');
    if (d.status === 'complete') expect(d.echoes.every((e) => e.path.length === 11 && e.path[0] === '1')).toBe(true);
    expect(r.content[0]!.text).toContain('History, not a forecast');
    const bad = await callTool('find_echoes', { seriesKey: KEY, window: 3 });
    expect(bad.isError).toBe(true);
  });

  it('evaluate_sma_cross finds exactly the hand-computed crossings, with exact operands', async () => {
    const N = 10;
    const r = await callTool('evaluate_sma_cross', { seriesKey: KEY, period: N, direction: 'up', bars: 200 });
    expect(r.isError).toBe(false);
    const out = r.structuredContent as { dataRevision: string; status: string; matches: Array<{ barId: string; operands: Array<{ name: string; value: string }> }>; persisted: boolean; summary: { endpoints: number } };
    expect(out.persisted).toBe(false);
    expect(out.summary.endpoints).toBe(200);
    // Independent check on the same frozen revision: C[t-1]·N <= sum(C[t-N..t-1]) and C[t]·N > sum(C[t-N+1..t]).
    const buf = market.get(KEY)!;
    const bars = buf.atRevision(out.dataRevision)!;
    const closes = bars.map((b) => new Dx(b.close));
    const expected: string[] = [];
    for (let t = bars.length - 200; t < bars.length; t++) {
      const ended = [...Array(N + 1).keys()].every((k) => bars[t - k]!.quality.phase === 'interval_ended' && bars[t - k]!.quality.reconciliation === 'provider_reconciled');
      if (!ended) continue;
      let prev = new Dx(0);
      let cur = new Dx(0);
      for (let i = t - N; i < t; i++) prev = prev.plus(closes[i]!);
      for (let i = t - N + 1; i <= t; i++) cur = cur.plus(closes[i]!);
      if (closes[t - 1]!.times(N).lte(prev) && closes[t]!.times(N).gt(cur)) expected.push(bars[t]!.id);
    }
    expect(out.matches.map((m) => m.barId).sort()).toEqual(expected.slice(-50).sort());
    for (const m of out.matches) expect(m.operands.map((o) => o.name)).toEqual(['previousClose', 'previousSma', 'currentClose', 'currentSma']);
  });

  it('next_close_threshold equals the hand-computed boundary S/(N-1) at the last settled bar', async () => {
    const N = 20;
    const r = await callTool('next_close_threshold', { seriesKey: KEY, period: N });
    const out = r.structuredContent as { status: string; anchorBarId: string; boundary: string; dataRevision: string; hypothetical: boolean };
    expect(out.hypothetical).toBe(true);
    expect(out.status).toBe('available');
    const bars = market.get(KEY)!.atRevision(out.dataRevision)!;
    let a = bars.length - 1;
    while (bars[a]!.quality.phase !== 'interval_ended' || bars[a]!.quality.reconciliation !== 'provider_reconciled') a--;
    expect(out.anchorBarId).toBe(bars[a]!.id);
    let S = new Dx(0);
    for (let i = a - (N - 2); i <= a; i++) S = S.plus(bars[i]!.close);
    expect(new Dx(out.boundary).eq(S.div(N - 1))).toBe(true);
    expect(r.content[0]!.text).toContain('not a prediction');
  });

  it('reports tool failures as isError results the model can read', async () => {
    const bad = await callTool('evaluate_sma_cross', { seriesKey: KEY, period: 1 });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain('INVALID_REQUEST');
    const missing = await callTool('describe_chart', { symbol: 'NOPE/USD' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain('NOT_FOUND');
    const extra = await callTool('list_instruments', { surprise: true });
    expect(extra.isError).toBe(true);
    const shareOnly = await rpc('tools/call', { name: 'read_snapshot', arguments: {} });
    expect(shareOnly.json().error.code).toBe(-32602);
  });
});

describe('MCP with a share token', () => {
  async function sharedSnapshot() {
    const s = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
    const h = { cookie: String(s.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': s.json().csrfToken as string, origin: ORIGIN };
    const inv = (await app.inject({ method: 'POST', url: '/api/v1/investigations', headers: h, payload: { title: 'Shared', view: emptyView(KEY) } })).json().investigation as { id: string };
    const buf = market.get(KEY)!;
    const bars = buf.current();
    const range = { fromBarId: bars[bars.length - 300]!.id, toBarId: bars[bars.length - 1]!.id };
    const snap = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/investigations/${inv.id}/snapshots`,
        headers: h,
        payload: { expectedViewRevision: 0, seriesKey: KEY, requestedDataRevision: buf.revision, allowNewerRevision: true, context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null }, policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' }, cutoffAt: null },
      })
    ).json().snapshot as Snapshot;
    const evRes = await app.inject({ method: 'POST', url: `/api/v1/snapshots/${snap.id}/evaluate`, headers: h, payload: { kind: 'query', query: { kind: 'sma_cross', period: 5, direction: 'up' }, scope: range } });
    expect(evRes.statusCode, evRes.body).toBe(200);
    const ev = evRes.json();
    const share = await app.inject({ method: 'POST', url: `/api/v1/investigations/${inv.id}/shares`, headers: h, payload: { target: 'snapshot', snapshotId: snap.id } });
    expect(share.statusCode).toBe(201);
    return { snap, evidenceIds: (ev.evidence as Array<{ id: string }>).map((e) => e.id), token: share.json().token as string, shareId: share.json().shareId as string, h };
  }

  it('adds read_snapshot and read_evidence scoped to the shared snapshot', async () => {
    const a = await sharedSnapshot();
    const b = await sharedSnapshot();
    const auth = { authorization: `Bearer ${a.token}` };
    const tools = (await rpc('tools/list', undefined, auth)).json().result.tools.map((t: { name: string }) => t.name);
    expect(tools).toContain('read_snapshot');
    expect(tools).toContain('read_evidence');

    const snap = await callTool('read_snapshot', {}, auth);
    expect(snap.isError).toBe(false);
    const sc = snap.structuredContent as { snapshot: { id: string; contentHash: string }; bars?: unknown; evaluations: Array<{ evidenceIds: string[] }> };
    expect(sc.snapshot).toMatchObject({ id: a.snap.id, contentHash: a.snap.contentHash });
    expect(sc.bars).toBeUndefined();
    expect(sc.evaluations).toHaveLength(1);

    expect(a.evidenceIds.length).toBeGreaterThan(0);
    const ev = await callTool('read_evidence', { evidenceId: a.evidenceIds[0] }, auth);
    expect(ev.isError).toBe(false);
    expect((ev.structuredContent as { evidence: { snapshotId: string } }).evidence.snapshotId).toBe(a.snap.id);
    // Evidence of another snapshot is invisible through this share.
    const foreign = await callTool('read_evidence', { evidenceId: b.evidenceIds[0] }, auth);
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0]!.text).toContain('NOT_FOUND');
  });

  it('read_snapshot lists a next_close scenario with its evidence id, request and scenario block', async () => {
    const a = await sharedSnapshot();
    const page = await app.inject({ method: 'GET', url: `/api/v1/snapshots/${a.snap.id}?limit=100`, headers: a.h });
    const anchorBarId = (page.json().bars as Array<{ id: string }>)[99]!.id;
    const saved = await app.inject({
      method: 'POST',
      url: `/api/v1/snapshots/${a.snap.id}/evaluate`,
      headers: a.h,
      payload: { kind: 'next_close', anchorBarId, period: 20, assumedNextClose: '123.45' },
    });
    expect(saved.statusCode).toBe(200);
    const scenarioEval = saved.json() as { evaluationId: string; evidence: Array<{ id: string }>; scenario: { positionVsSma: string } };
    expect(scenarioEval.evidence).toHaveLength(1);
    const auth = { authorization: `Bearer ${a.token}` };
    const res = await callTool('read_snapshot', {}, auth);
    expect(res.isError).toBe(false);
    const evaluations = (res.structuredContent as { evaluations: Array<Record<string, unknown>> }).evaluations;
    expect(evaluations).toHaveLength(2);
    const sc = evaluations.find((e) => e.evaluationId === scenarioEval.evaluationId)!;
    expect(sc).toMatchObject({
      operation: 'next_close',
      query: null,
      evidenceIds: [scenarioEval.evidence[0]!.id],
      evidenceCount: 1,
      request: { anchorBarId, period: 20, assumedNextClose: '123.45' },
      scenario: { anchorBarId, period: 20, assumedNextClose: '123.45', baseSnapshotId: a.snap.id, positionVsSma: scenarioEval.scenario.positionVsSma },
      hypothetical: true,
    });
    // The rule evaluation keeps its query and match ids.
    const rule = evaluations.find((e) => e.operation === 'query')!;
    expect(rule).toMatchObject({ query: { kind: 'sma_cross', period: 5, direction: 'up' }, evidenceCount: a.evidenceIds.length });
    expect(rule.scenario).toBeUndefined();
    expect(res.content[0]!.text).toContain(`${scenarioEval.evaluationId} (next-close scenario: assumed close 123.45 vs SMA20`);
    // The listed evidence id resolves through read_evidence.
    const ev = await callTool('read_evidence', { evidenceId: scenarioEval.evidence[0]!.id }, auth);
    expect(ev.isError).toBe(false);
    expect((ev.structuredContent as { evidence: { formulaId: string } }).evidence.formulaId).toMatch(/next_close/);
  });

  it('read_snapshot describes only the most recent N bars when asked', async () => {
    const a = await sharedSnapshot(); // 300 bars
    const auth = { authorization: `Bearer ${a.token}` };
    const ok = await callTool('read_snapshot', { bars: 120, indicators: 'sma:20' }, auth);
    expect(ok.isError).toBe(false);
    const sc = ok.structuredContent as { barCount: number; snapshot: { barCount: number }; facts: { lastBarId: string } };
    expect(sc.barCount).toBe(120);
    expect(sc.snapshot.barCount).toBe(300);
    expect(sc.facts.lastBarId).toBe(a.snap.context.searchRange!.toBarId);
    expect((await callTool('read_snapshot', { bars: 0 }, auth)).isError).toBe(true);
  });

  it('a revoked or unknown token fails with 401', async () => {
    const a = await sharedSnapshot();
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/shares/${a.shareId}`, headers: a.h });
    expect(del.statusCode).toBe(204);
    expect((await rpc('tools/list', undefined, { authorization: `Bearer ${a.token}` })).statusCode).toBe(401);
    expect((await rpc('tools/list', undefined, { authorization: 'Bearer tsh_not-a-real-token' })).statusCode).toBe(401);
  });
});

describe('MCP rate limit', () => {
  it('allows 120 requests per minute per address', async () => {
    const built = await buildApp(testConfig());
    await built.app.ready();
    try {
      const ping = () => built.app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
      for (let i = 0; i < 120; i++) expect((await ping()).statusCode).toBe(200);
      const limited = await ping();
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe(-32000);
    } finally {
      await built.app.close();
    }
  });
});
