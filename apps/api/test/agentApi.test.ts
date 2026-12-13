import { emptyView, type Snapshot } from '@trace/contracts';
import { canonicalJson } from '@trace/engine';
import DecimalBase from 'decimal.js';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sourceText, type ChartSource } from '../src/agentApi.ts';
import { buildApp } from '../src/app.ts';
import { EngineGate } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';

// Integration tests through app.inject: a loaded machine (parallel suites) can exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });

// Independent arithmetic for hand checks: same precision contract as the engine, separate code path.
const Dx = DecimalBase.clone({ precision: 40, rounding: DecimalBase.ROUND_HALF_EVEN, toExpNeg: -60, toExpPos: 60 });
const ORIGIN = 'http://localhost:5173';
const KEY = SYNTHETIC_IDENTITY.seriesKey;
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

const testConfig = () => loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' });

let app: FastifyInstance;
let market: MarketRegistry;

// Explicit hook timeouts: building the app (migrations, fixture history) can exceed the 10 s default on a loaded machine.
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

interface Client {
  cookie: string;
  csrf: string;
}
async function newClient(): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken };
}
const call = (c: Client, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });

async function captureSnapshot(c: Client): Promise<Snapshot> {
  const inv = (await call(c, 'POST', '/api/v1/investigations', { title: 'Agent test', view: emptyView(KEY) })).json().investigation as { id: string };
  const buf = market.get(KEY)!;
  const bars = buf.current();
  const range = { fromBarId: bars[bars.length - 300]!.id, toBarId: bars[bars.length - 1]!.id };
  const res = await call(c, 'POST', `/api/v1/investigations/${inv.id}/snapshots`, {
    expectedViewRevision: 0,
    seriesKey: KEY,
    requestedDataRevision: buf.revision,
    allowNewerRevision: true,
    context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null },
    policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
    cutoffAt: null,
  });
  expect(res.statusCode).toBe(201);
  return res.json().snapshot as Snapshot;
}

describe('GET /api/v1/agent/chart (public)', () => {
  it('serves the frozen live buffer without a cookie, with CORS, hashes and engine facts', async () => {
    const buf = market.get(KEY)!;
    const res = await app.inject({ method: 'GET', url: `/api/v1/agent/chart?seriesKey=${KEY}&bars=100` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const d = res.json();
    expect(d.instrument.symbol).toBe('DEMO/USD');
    expect(d.source).toMatchObject({ provider: 'synthetic_fixture', mode: 'synthetic', synthetic: true });
    expect(d.dataRevision).toBe(buf.revision);
    expect(d.bars).toHaveLength(100);
    expect(d.barCount).toBe(100);
    // Same bars as the buffer the chart streams, newest last.
    const tail = buf.current().slice(-100);
    expect(d.bars.map((b: { id: string }) => b.id)).toEqual(tail.map((b) => b.id));
    expect(d.bars[99]).toMatchObject({ close: tail[99]!.close, phase: tail[99]!.quality.phase });
    for (const b of d.bars) for (const f of ['open', 'high', 'low', 'close']) expect(typeof b[f]).toBe('string');
    // contentHash is reproducible from the response alone.
    expect(d.contentHash).toBe(sha256(canonicalJson({ seriesKey: d.seriesKey, dataRevision: d.dataRevision, bars: d.bars })));
    expect(d.summary).toContain('DEMO/USD · 1min');
    expect(d.summary).toContain('not market data');
    expect(d.links.mcp).toMatch(/\/mcp$/);
    expect(d.disclaimer).toMatch(/Not a forecast/);
  });

  it('computes indicators from the returned bars only; facts agree with the series (hand-checked SMA20)', async () => {
    const res = await app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=60&indicators=sma:20,ema:10,rsi:14,bb:20:2`);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(Object.keys(d.indicators).sort()).toEqual(['bb20', 'ema10', 'rsi14', 'sma20']);
    const sma = d.indicators.sma20;
    expect(sma.series).toHaveLength(60);
    expect(sma.series.slice(0, 19).every((v: unknown) => v === null)).toBe(true);
    expect(sma.series[19]).not.toBeNull();
    // Independent SMA20 at the last bar: sum of the last 20 closes / 20.
    const closes = (d.bars as Array<{ close: string }>).map((b) => b.close);
    let sum = new Dx(0);
    for (const c of closes.slice(-20)) sum = sum.plus(c);
    expect(new Dx(sma.last).eq(sum.div(20))).toBe(true);
    expect(d.facts.sma.value).toBe(sma.last);
    expect(d.facts.rsi.value).toBe(d.indicators.rsi14.last);
    expect(d.indicators.bb20.last).toEqual(expect.objectContaining({ upper: expect.any(String), mid: sma.last, lower: expect.any(String) }));
    const ledgerIds = (d.facts.ledger as Array<{ id: string }>).map((f) => f.id);
    expect(ledgerIds).toContain('lastClose');
    expect(ledgerIds).toContain('ema10');
    // The Bollinger series key and its ledger facts share one name, with the same values.
    const fact = (id: string) => (d.facts.ledger as Array<{ id: string; value: string }>).find((f) => f.id === id)?.value;
    expect(fact('bb20.upper')).toBe(d.indicators.bb20.last.upper);
    expect(fact('bb20.mid')).toBe(d.indicators.bb20.last.mid);
    expect(fact('bb20.lower')).toBe(d.indicators.bb20.last.lower);
    // Position comes from the exact comparison, never from a rounded display value.
    const last = new Dx(closes[59]!);
    const expected = last.times(20).comparedTo(sum);
    expect(d.facts.sma.position).toBe(expected > 0 ? 'above' : expected === 0 ? 'at' : 'below');
  });

  it('names a Bollinger band with another k bb{N}k{k}, the same as its ledger facts', async () => {
    const res = await app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=40&indicators=bb:20:2.50,bb:20:2.0`);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(Object.keys(d.indicators).sort()).toEqual(['bb20', 'bb20k2.5']);
    expect(d.indicators['bb20k2.5'].params).toEqual({ period: 20, k: '2.5' });
    const ledger = new Map((d.facts.ledger as Array<{ id: string; value: string }>).map((f) => [f.id, f.value]));
    for (const key of ['bb20', 'bb20k2.5']) for (const band of ['upper', 'mid', 'lower']) expect(ledger.get(`${key}.${band}`)).toBe(d.indicators[key].last[band]);
    // The links repeat the request in canonical form.
    expect(d.links.self).toContain(encodeURIComponent('bb:20:2.5,bb:20:2'));
  });

  it('labels each feed state honestly in the summary, including an unwatched series', () => {
    const src = (transport: ChartSource['transport'], detail: string | null = null): ChartSource => ({
      provider: 'twelve_data',
      providerLabel: 'Twelve Data',
      mode: 'live',
      synthetic: false,
      transport,
      detail,
      lastObservedAt: '2026-12-12T10:00:00Z',
      ageSeconds: 600,
    });
    expect(sourceText(src('closed', 'Not watched, so not updated: Twelve Data updates resume when someone opens this series'))).toBe(
      'Twelve Data (not updated while nobody watches, last update 600 s ago)',
    );
    expect(sourceText(src('live', 'Polling every 120 s'))).toBe('Twelve Data (live via REST polling, last update 600 s ago)');
    expect(sourceText(src('degraded', 'Polling paused…'))).toBe('Twelve Data (feed degraded, last update 600 s ago)');
    expect(sourceText({ ...src('closed'), ageSeconds: null })).toBe('Twelve Data (not updated while nobody watches)');
  });

  it('returns the deterministic text summary for format=text and Accept: text/plain', async () => {
    const json = (await app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=50`)).json();
    const text = await app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=50&format=text`);
    expect(text.statusCode).toBe(200);
    expect(text.headers['content-type']).toMatch(/^text\/plain/);
    expect(text.body.startsWith(json.summary)).toBe(true);
    expect(text.body).toContain(`Bars hash (sha256): ${json.contentHash}`);
    const negotiated = await app.inject({ url: `/api/v1/agent/chart?seriesKey=${KEY}&bars=50`, headers: { accept: 'text/plain' } });
    expect(negotiated.headers['content-type']).toMatch(/^text\/plain/);
    // Identical apart from the request instant.
    const withoutAsOf = (t: string) => t.replace(/ · as of \S+/, '');
    expect(withoutAsOf(negotiated.body)).toBe(withoutAsOf(text.body));
  });

  it('selects by symbol and interval, case-insensitively, and never creates a series', async () => {
    const before = market.identities().length;
    const ok = await app.inject('/api/v1/agent/chart?symbol=demo/usd&interval=1min&bars=5');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().seriesKey).toBe(KEY);
    const missing = await app.inject('/api/v1/agent/chart?symbol=AAPL&interval=1day');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.message).toContain(KEY);
    expect(missing.headers['access-control-allow-origin']).toBe('*');
    expect(market.identities().length).toBe(before);
  });

  it('rejects bad parameters with field details', async () => {
    for (const q of ['bars=0', 'bars=201', 'indicators=foo:3', 'indicators=sma:1', 'indicators=rsi:200', 'indicators=sma:20:2', 'indicators=sma:5,sma:6,sma:7,sma:8,sma:9,sma:10', 'format=xml']) {
      const res = await app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code).toBe('INVALID_REQUEST');
    }
  });

  it('answers CORS preflight and lists loaded series publicly', async () => {
    const pre = await app.inject({ method: 'OPTIONS', url: '/api/v1/agent/chart', headers: { origin: 'https://agent.example', 'access-control-request-method': 'GET' } });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('*');
    const list = await app.inject('/api/v1/agent/instruments');
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ seriesKey: KEY, mode: 'synthetic', synthetic: true })]));
  });
});

describe('agent docs', () => {
  it('serves llms.txt at both paths with endpoints, semantics and the MCP line for this origin', async () => {
    const res = await app.inject('/llms.txt');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.body).toContain('# Trace');
    expect(res.body).toContain('claude mcp add --transport http trace http://localhost/mcp');
    expect(res.body).toContain('/api/v1/agent/chart?');
    expect(res.body).toContain('insufficient_data');
    expect(res.body).toContain('forecast or investment advice');
    expect(res.body).toContain('symbol=DEMO/USD&interval=1min');
    // Bollinger keys are documented as the ledger's names.
    expect(res.body).toContain('`bb20k2.5`');
    expect(res.body).toContain('`bb20.upper`');
    expect(res.body).not.toContain('bb20_2');
    const wk = await app.inject('/.well-known/llms.txt');
    expect(wk.body).toBe(res.body);
  });

  it('never echoes a spoofed Host header', async () => {
    const res = await app.inject({ url: '/llms.txt', headers: { host: 'evil.example' } });
    expect(res.body).not.toContain('evil.example');
    expect(res.body).toContain('https://trace.42studio.fit/mcp');
  });

  it('serves an OpenAPI 3.1 document for the agent surface', async () => {
    const res = await app.inject('/api/v1/openapi.json');
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(['/api/v1/agent/chart', '/api/v1/snapshots/{snapshotId}/describe', '/mcp', '/api/v1/shares/resolve']));
    // Every field /api/v1/agent/instruments returns is in the LoadedSeries schema.
    const items = (await app.inject('/api/v1/agent/instruments')).json().items as Array<Record<string, unknown>>;
    const props = Object.keys(doc.components.schemas.LoadedSeries.properties);
    for (const field of Object.keys(items[0]!)) expect(props, field).toContain(field);
    expect(props).toContain('venue');
    // The live chart reads at most 200 bars, which always fit the work budget: it documents no 422 (the docs pack
    // agrees); the snapshot description, which can read 5,000 bars, does.
    expect(Object.keys(doc.paths['/api/v1/agent/chart'].get.responses).sort()).toEqual(['200', '400', '404', '429']);
    expect(Object.keys(doc.paths['/api/v1/snapshots/{snapshotId}/describe'].get.responses)).toContain('422');
  });
});

describe('GET /api/v1/snapshots/:id/describe', () => {
  it('describes the frozen snapshot for its owner, unchanged by later live corrections', async () => {
    const c = await newClient();
    const snap = await captureSnapshot(c);
    const res = await call(c, 'GET', `/api/v1/snapshots/${snap.id}/describe?indicators=sma:20,rsi:14`);
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.source).toMatchObject({ mode: 'snapshot', synthetic: true, capturedAt: snap.capturedAt });
    expect(d.snapshot).toMatchObject({ id: snap.id, contentHash: snap.contentHash, barCount: 300 });
    expect(d.barCount).toBe(300);
    expect(d.dataRevision).toBe(snap.dataRevision);
    expect(d.contentHash).toBe(sha256(canonicalJson({ seriesKey: d.seriesKey, dataRevision: d.dataRevision, bars: d.bars })));
    expect(d.summary).toContain('snapshot captured');

    const buf = market.get(KEY)!;
    const lastBar = buf.last()!;
    buf.upsert([{ ...lastBar, close: lastBar.high }], 'correction');
    const again = (await call(c, 'GET', `/api/v1/snapshots/${snap.id}/describe?indicators=sma:20,rsi:14`)).json();
    expect(again.contentHash).toBe(d.contentHash);
    expect(again.summary).toBe(d.summary);

    const compact = (await call(c, 'GET', `/api/v1/snapshots/${snap.id}/describe?compact=true`)).json();
    expect(compact.bars).toBeUndefined();
    expect(compact.indicators.sma20.series).toBeUndefined();
    expect(compact.indicators.sma20.last).toBe(d.indicators.sma20.last);

    const text = await call(c, 'GET', `/api/v1/snapshots/${snap.id}/describe?format=text`);
    expect(text.body).toContain(`Snapshot ${snap.id} · content hash ${snap.contentHash}`);
  });

  it('is non-disclosing for other sessions and requires a credential', async () => {
    const owner = await newClient();
    const other = await newClient();
    const snap = await captureSnapshot(owner);
    expect((await call(other, 'GET', `/api/v1/snapshots/${snap.id}/describe`)).statusCode).toBe(404);
    expect((await app.inject(`/api/v1/snapshots/${snap.id}/describe`)).statusCode).toBe(401);
  });
});

describe('public rate limit', () => {
  it('allows 60 requests per minute per address, then 429 with Retry-After', async () => {
    const built = await buildApp(testConfig());
    await built.app.ready();
    try {
      for (let i = 0; i < 60; i++) expect((await built.app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=1`)).statusCode).toBe(200);
      const limited = await built.app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=1`);
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBe('60');
      expect(limited.headers['access-control-allow-origin']).toBe('*');
    } finally {
      await built.app.close();
    }
  });
});
