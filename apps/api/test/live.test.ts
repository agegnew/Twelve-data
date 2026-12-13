// Agent Pen: live links between a person's tab and their own MCP agent.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { EngineGate } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { LiveEvent, LiveLinks } from '../src/live.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';

vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = 'http://localhost:5173';
const KEY = SYNTHETIC_IDENTITY.seriesKey;
let app: FastifyInstance;
let market: MarketRegistry;
let live: LiveLinks;

beforeAll(async () => {
  const built = await buildApp(loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' }), {
    engineGate: new EngineGate(500, 1000, () => 0),
  });
  app = built.app;
  market = built.market;
  live = built.services.live;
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
const call = (c: Client, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });

let nextId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: `/mcp?live=${token}`,
    headers: { 'content-type': 'application/json', 'user-agent': 'claude-code/2.1 (test)' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res;
}

function view(bars: Array<{ id: string }>) {
  const last = market.get(KEY)!.current().at(-1)!;
  return {
    seriesKey: KEY,
    symbol: 'DEMO/USD',
    interval: '1min',
    provider: 'synthetic_fixture',
    visible: { fromBarId: bars[0]!.id, toBarId: bars.at(-1)!.id, count: bars.length },
    latest: { barId: last.id, time: '2026-12-13T10:00:00Z', open: last.open, high: last.high, low: last.low, close: last.close, forming: false },
    summary: 'View: the person is looking at DEMO/USD on the 1min chart.',
    indicators: ['SMA 20'],
    drawings: ['The person drew (newest) a green (bullish) freehand circle around b1 to b2'],
    marks: [],
    alerts: [{ price: last.close, label: 'Test' }],
    echoes: [],
    applied: [],
  };
}

describe('Agent Pen live links', () => {
  it('a person creates a link, publishes the view, and their agent sees exactly it', async () => {
    const me = await newClient();
    const created = await call(me, 'POST', '/api/v1/live-links');
    expect(created.statusCode).toBe(201);
    const link = created.json() as { id: string; token: string; mcpUrl: string; expiresAt: string };
    expect(link.token).toMatch(/^tlv_/);
    expect(link.mcpUrl).toBe(`${ORIGIN}/mcp?live=${link.token}`);

    // Before the browser publishes, get_view says so instead of inventing a view.
    const early = (await tool(link.token, 'get_view')).json().result;
    expect(early.isError).toBe(false);
    expect(early.structuredContent.view).toBeNull();

    const bars = market.get(KEY)!.current().slice(-30);
    expect((await call(me, 'PUT', `/api/v1/live-links/${link.id}/view`, view(bars))).statusCode).toBe(204);

    const seen = (await tool(link.token, 'get_view')).json().result;
    expect(seen.content[0].text).toContain('DEMO/USD on the 1min chart');
    expect(seen.content[0].text).toContain('freehand circle');
    expect(seen.structuredContent.visibleBars.map((b: { id: string }) => b.id)).toEqual(bars.map((b) => b.id));

    // The Agent's-eye view is the same output, plus the activity feed.
    const eye = (await call(me, 'GET', `/api/v1/live-links/${link.id}/agent-view`)).json();
    expect(eye.text).toBe(seen.content[0].text);
    expect(eye.activity.map((a: { tool: string; client: string }) => `${a.client}:${a.tool}`)).toEqual(['claude-code:get_view', 'claude-code:get_view']);
  });

  it("only the live tools' link sees the live tools; plain MCP clients do not", async () => {
    const plain = await app.inject({ method: 'POST', url: '/mcp', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const names = (plain.json().result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).not.toContain('draw');
    const me = await newClient();
    const link = (await call(me, 'POST', '/api/v1/live-links')).json() as { token: string };
    const res = await app.inject({ method: 'POST', url: `/mcp?live=${link.token}`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
    const tools = res.json().result.tools as Array<{ name: string; annotations: { readOnlyHint: boolean } }>;
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['get_view', 'draw', 'clear_drawings', 'control_chart', 'describe_chart']));
    expect(tools.find((t) => t.name === 'draw')!.annotations.readOnlyHint).toBe(false);
    expect(tools.find((t) => t.name === 'get_view')!.annotations.readOnlyHint).toBe(true);
    const bad = await app.inject({ method: 'POST', url: '/mcp?live=tlv_nope', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) });
    expect(bad.statusCode).toBe(401);
  });

  it("draw and control_chart reach the person's tab, resolved against their candles", async () => {
    const me = await newClient();
    const link = (await call(me, 'POST', '/api/v1/live-links')).json() as { id: string; token: string };
    const all = market.get(KEY)!.current();
    await call(me, 'PUT', `/api/v1/live-links/${link.id}/view`, view(all.slice(-20)));
    // Listen the way the browser's event stream does (through the service: inject cannot hold a stream open).
    const events: LiveEvent[] = [];
    const l = live.byAgentToken(link.token)!;
    const off = live.subscribe(l, (e) => events.push(e));

    const last = all.at(-1)!;
    const drew = (await tool(link.token, 'draw', {
      drawings: [
        { kind: 'circle', bar: 'last-5', toBar: 'last', label: 'Recent push', tone: 'bull' },
        { kind: 'line', price: last.close, label: 'Now' },
        { kind: 'path', points: [{ bar: 'last', price: last.close }, { bar: 'last+5', price: 123.5 }], label: 'Maybe', tone: 'bull' },
      ],
    })).json().result;
    expect(drew.isError).toBe(false);
    const d = events.find((e) => e.type === 'draw') as Extract<LiveEvent, { type: 'draw' }>;
    expect(d.clear).toBe(false);
    expect(d.drawings[0]).toEqual({ kind: 'circle', barId: all.at(-6)!.id, toBarId: last.id, price: null, label: 'Recent push', tone: 'bull', by: 'agent' });
    expect(d.drawings[2]).toEqual({ kind: 'path', points: [{ barId: last.id, price: last.close }, { barId: `${last.id}+5`, price: '123.5' }], label: 'Maybe', tone: 'bull', by: 'agent' });

    const ctl = (await tool(link.token, 'control_chart', { actions: [{ kind: 'indicator', op: 'add', indicator: 'ema', period: 50 }, { kind: 'series', interval: '1h' }] })).json().result;
    expect(ctl.isError).toBe(false);
    const a = events.find((e) => e.type === 'actions') as Extract<LiveEvent, { type: 'actions' }>;
    expect(a.actions).toEqual([
      { kind: 'indicator', op: 'add', indicator: 'ema', period: 50, k: null },
      { kind: 'series', symbol: null, interval: '1h' },
    ]);

    // Bad input comes back as a readable tool error, not a broken chart.
    const wrong = (await tool(link.token, 'draw', { drawings: [{ kind: 'circle', bar: 'not-a-bar', label: 'x' }] })).json().result;
    expect(wrong.isError).toBe(true);
    expect(wrong.content[0].text).toContain('not a candle on this chart');
    const neg = (await tool(link.token, 'draw', { drawings: [{ kind: 'line', price: '-5' }] })).json().result;
    expect(neg.isError).toBe(true);
    off();
  });

  it('links are private to their owner and end on revoke', async () => {
    const me = await newClient();
    const other = await newClient();
    const link = (await call(me, 'POST', '/api/v1/live-links')).json() as { id: string; token: string };
    expect((await call(other, 'GET', `/api/v1/live-links/${link.id}/agent-view`)).statusCode).toBe(404);
    expect((await call(other, 'PUT', `/api/v1/live-links/${link.id}/view`, view(market.get(KEY)!.current().slice(-5)))).statusCode).toBe(404);
    expect((await call(other, 'DELETE', `/api/v1/live-links/${link.id}`)).statusCode).toBe(404);
    expect((await call(me, 'DELETE', `/api/v1/live-links/${link.id}`)).statusCode).toBe(204);
    expect((await tool(link.token, 'get_view')).statusCode).toBe(401);
    expect((await call(me, 'GET', `/api/v1/live-links/${link.id}/agent-view`)).statusCode).toBe(404);
  });

  it('a malformed view is refused whole', async () => {
    const me = await newClient();
    const link = (await call(me, 'POST', '/api/v1/live-links')).json() as { id: string };
    const v = { ...view(market.get(KEY)!.current().slice(-5)), extra: 'no' };
    expect((await call(me, 'PUT', `/api/v1/live-links/${link.id}/view`, v)).statusCode).toBe(400);
  });

  it('keeps at most three links per person (the oldest ends)', async () => {
    const me = await newClient();
    const links = [];
    for (let i = 0; i < 4; i++) links.push((await call(me, 'POST', '/api/v1/live-links')).json() as { id: string; token: string });
    expect((await tool(links[0]!.token, 'get_view')).statusCode).toBe(401);
    expect((await tool(links[3]!.token, 'get_view')).statusCode).toBe(200);
  });
});
