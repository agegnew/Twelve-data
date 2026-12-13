// Service-level tests for POST /snapshots/:id/evaluate (query families + next_close), GET /evaluations/:id and
// GET /evaluations/:id/outcomes. Inputs are hand-made bars put into the synthetic buffer before capture; every
// expected number is worked out by hand in the comments (the engine has its own fixture tests).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  emptyView,
  NextCloseEvaluationResponse,
  OutcomesResponse,
  QueryEvaluationResponse,
  type Bar,
  type Evidence,
  type Snapshot,
} from '@trace/contracts';
import { contentHashInput, D, ENGINE_VERSION, queryHashInput } from '@trace/engine';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { EngineGate } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { EvaluationService } from '../src/evaluations.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';

// Integration tests through app.inject: a loaded machine (parallel suites) can exceed vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });

const ORIGIN = 'http://localhost:5173';
const here = dirname(fileURLToPath(import.meta.url));
const examples = resolve(here, '../../../trace-documentation/trace-documentation/examples');
const readExample = (name: string) => JSON.parse(readFileSync(resolve(examples, name), 'utf8'));
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const decEq = (a: string | null | undefined, b: string | null) => (a === null || a === undefined || b === null ? a === b : new D(a).eq(new D(b)));

// Contract-pack bars: bar_001..bar_019 close 100.00 (high 101.00), bar_020 close 99.00, bar_021 close 102.00 (high 103.00).
const DOCS_BARS: Bar[] = readExample('response-snapshot.json').bars;
const NEXT_CLOSE_REQUEST = readExample('request-next-close.json');
const NEXT_CLOSE_EXAMPLE = readExample('response-next-close.json');

let app: FastifyInstance;
let market: MarketRegistry;
let db: Db;
let services: BuiltApp['services'];

interface Client {
  cookie: string;
  csrf: string;
}

async function newClient(): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  expect(res.statusCode).toBe(201);
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken };
}

function call(c: Client, method: 'GET' | 'POST', url: string, payload?: unknown) {
  return app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });
}

const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');

/** Contiguous, settled one-minute bars with O=H=L=C. */
function fixtureBars(prefix: string, closes: readonly string[]): Bar[] {
  const start = Date.UTC(2026, 0, 2);
  return closes.map((close, i) => ({
    id: `${prefix}${String(i + 1).padStart(3, '0')}`,
    time: { kind: 'instant', timestamp: iso(start + i * 60_000) },
    endAt: iso(start + (i + 1) * 60_000),
    open: close,
    high: close,
    low: close,
    close,
    volume: null,
    volumeMeaning: 'unavailable',
    origin: 'provider_history',
    quality: { phase: 'interval_ended', observedCoverage: 'unknown', reconciliation: 'provider_reconciled', reasons: [] },
  }));
}

/** Puts `bars` in the synthetic buffer and freezes all of them into a new snapshot owned by `c`. */
async function snapshotOf(c: Client, bars: readonly Bar[]): Promise<Snapshot> {
  const buf = market.get(SYNTHETIC_IDENTITY.seriesKey)!;
  buf.replaceAll(JSON.parse(JSON.stringify(bars)) as Bar[]);
  const inv = await call(c, 'POST', '/api/v1/investigations', { title: 'Evaluations', view: emptyView(SYNTHETIC_IDENTITY.seriesKey) });
  expect(inv.statusCode).toBe(201);
  const range = { fromBarId: bars[0]!.id, toBarId: bars[bars.length - 1]!.id };
  const cap = await call(c, 'POST', `/api/v1/investigations/${inv.json().investigation.id}/snapshots`, {
    expectedViewRevision: 0,
    seriesKey: SYNTHETIC_IDENTITY.seriesKey,
    requestedDataRevision: buf.revision,
    allowNewerRevision: false,
    context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null },
    policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
    cutoffAt: null,
  });
  expect(cap.statusCode).toBe(201);
  const snap = cap.json().snapshot as Snapshot;
  expect(snap.barCount).toBe(bars.length);
  return snap;
}

const evaluationCount = () => (db.prepare('SELECT COUNT(*) AS n FROM evaluations').get() as { n: number }).n;

beforeAll(async () => {
  const config = loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000' });
  // A gate whose clock never moves never fills, so machine load cannot refuse engine work here (the gate has its own tests).
  const built = await buildApp(config, { engineGate: new EngineGate(500, 1000, () => 0) });
  app = built.app;
  market = built.market;
  db = built.db;
  services = built.services;
  await app.ready();
}, 30_000);
afterAll(async () => {
  await app.close();
}, 30_000);

describe('next_close evaluation (F09, DOMAIN_MODEL §7)', () => {
  it('reproduces the contract example on the contract bars and stores one immutable evaluation (TC-015)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, NEXT_CLOSE_REQUEST);
    expect(res.statusCode).toBe(200);
    const body = NextCloseEvaluationResponse.parse(res.json());
    const s = body.scenario;
    const ex = NEXT_CLOSE_EXAMPLE.scenario;

    // S = 17·100 + 99 + 102 = 1901; boundary 1901/19; prior SMA 2001/20 = 100.05; next SMA (1901+101)/20 = 100.1
    // 101·19 = 1919 > 1901 → above/match; anchor 102·20 = 2040 > 2001 → already above → no new upward cross
    expect(body.operation).toBe('next_close');
    expect(body.status).toBe('complete');
    expect(body.snapshotId).toBe(snap.id);
    expect(body.dataRevision).toBe(snap.dataRevision);
    expect(body.policy).toEqual({ barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' });
    expect(s.baseSnapshotId).toBe(snap.id);
    expect(s.anchorBarId).toBe('bar_021');
    expect(s.boundary).toBe('100.0526315789473684210526315789473684211');
    for (const k of ['previousClose', 'previousSma', 'precedingSum', 'boundary', 'hypotheticalSma', 'assumedNextClose'] as const) {
      expect(decEq(s[k], ex[k]), k).toBe(true);
    }
    expect([s.positionVsSma, s.nextAboveSma, s.newUpwardCross]).toEqual(['above', 'match', 'no_match']);
    expect(s.inputBarIds).toEqual(ex.inputBarIds);

    // One evidence item: status = nextAboveSma, operands named as in the contract example.
    expect(body.evidence).toHaveLength(1);
    const ev = body.evidence[0]!;
    expect(ev).toMatchObject({ snapshotId: snap.id, queryHash: body.queryHash, status: 'match', formulaId: 'next_close_above_sma_v1', result: null, reasons: [] });
    expect(ev.inputBarIds).toEqual(ex.inputBarIds);
    const exOperands = NEXT_CLOSE_EXAMPLE.evidence[0].operands as Array<{ name: string; value: string; unit: string }>;
    expect(ev.operands.map((o) => o.name)).toEqual(exOperands.map((o) => o.name));
    ev.operands.forEach((o, i) => {
      expect(decEq(o.value, exOperands[i]!.value), o.name).toBe(true);
      expect(o.unit).toBe('USD');
    });

    // queryHash = SHA-256 of the normalized operation bound to this snapshot and engine version (DOMAIN_MODEL §6).
    expect(body.queryHash).toBe(sha256(queryHashInput({ engineVersion: ENGINE_VERSION, primarySnapshotId: snap.id, inputSnapshotIds: [snap.id], operation: NEXT_CLOSE_REQUEST })));

    // Readable later with a fresh envelope and identical facts; evidence resolves on its own.
    const read = await call(c, 'GET', `/api/v1/evaluations/${body.evaluationId}`);
    expect(read.statusCode).toBe(200);
    const reread = NextCloseEvaluationResponse.parse(read.json());
    expect(reread.requestId).not.toBe(body.requestId);
    expect({ ...reread, requestId: '' }).toEqual({ ...body, requestId: '' });
    const one = await call(c, 'GET', `/api/v1/evidence/${ev.id}`);
    expect(one.json().evidence).toEqual(ev);
  });

  it('the hypothetical close never touches the snapshot or the series (TC-016)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const before = await call(c, 'GET', `/api/v1/snapshots/${snap.id}?limit=5000`);
    for (const assumed of ['101.00', '150', '0.01']) {
      const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, { ...NEXT_CLOSE_REQUEST, assumedNextClose: assumed });
      expect(res.statusCode).toBe(200);
    }
    const after = await call(c, 'GET', `/api/v1/snapshots/${snap.id}?limit=5000`);
    expect(after.json().snapshot).toEqual(before.json().snapshot);
    expect(after.json().bars).toEqual(DOCS_BARS);
    // contentHash recomputed from the stored metadata and every frozen bar still matches the capture.
    expect(sha256(contentHashInput(after.json().snapshot, after.json().bars))).toBe(snap.contentHash);
    const live = market.get(SYNTHETIC_IDENTITY.seriesKey)!.current();
    expect(live).toEqual(DOCS_BARS);
  });

  it('equality, a new upward cross and an unknown prior SMA on the TEST_PLAN fixture', async () => {
    const c = await newClient();
    // 120 then nineteen 100s (p001..p020): prior SMA = 2020/20 = 101, anchor 100 is below it; S = 1900, boundary 100
    const bars = fixtureBars('p', ['120', ...Array(19).fill('100')]);
    const snap = await snapshotOf(c, bars);
    const run = async (anchorBarId: string, assumedNextClose: string) => {
      const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, { kind: 'next_close', anchorBarId, period: 20, assumedNextClose });
      expect(res.statusCode).toBe(200);
      return NextCloseEvaluationResponse.parse(res.json());
    };

    // p = 100: 100·19 = 1900 = S → at; next SMA (1900+100)/20 = 100
    const at = await run('p020', '100');
    expect([at.scenario.positionVsSma, at.scenario.nextAboveSma, at.scenario.newUpwardCross]).toEqual(['at', 'no_match', 'no_match']);
    expect(decEq(at.scenario.hypotheticalSma, '100')).toBe(true);
    expect(at.evidence[0]!.status).toBe('no_match');

    // p = 100.01: 1900.19 > 1900 → above; prior below → new upward cross; next SMA 2000.01/20 = 100.0005
    const up = await run('p020', '100.01');
    expect([up.scenario.positionVsSma, up.scenario.nextAboveSma, up.scenario.newUpwardCross]).toEqual(['above', 'match', 'match']);
    expect(decEq(up.scenario.hypotheticalSma, '100.0005')).toBe(true);

    // anchor p019: S = 120 + 18·100 = 1920, boundary 1920/19 = 101 + 1/19; the prior SMA would need a bar before p001
    // p = 101: 101·19 = 1919 < 1920 → below; crossing unknown → partial, never no_match
    const early = await run('p019', '101');
    expect(early.status).toBe('partial');
    expect(early.scenario.boundary).toBe('101.0526315789473684210526315789473684211');
    expect([early.scenario.positionVsSma, early.scenario.nextAboveSma, early.scenario.newUpwardCross]).toEqual(['below', 'no_match', 'insufficient_data']);
    expect(early.scenario.previousSma).toBeNull();
    expect(early.reasons).toContain('PRIOR_SMA_UNAVAILABLE');
    // null operands are omitted, not sent as zero
    expect(early.evidence[0]!.operands.map((o) => o.name)).toEqual(['preceding19Sum', 'assumedNextClose', 'hypotheticalSma', 'previousClose']);
  });

  it('rejects an anchor outside the snapshot, a nonpositive price and provisional bars with 400, storing nothing', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const url = `/api/v1/snapshots/${snap.id}/evaluate`;
    const n = evaluationCount();

    const missing = await call(c, 'POST', url, { ...NEXT_CLOSE_REQUEST, anchorBarId: 'bar_999' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('INVALID_REQUEST');
    expect(missing.json().error.details).toEqual([{ field: 'anchorBarId', reason: 'Not a bar in this snapshot.' }]);

    for (const assumedNextClose of ['0', '-1', '0.00']) {
      const bad = await call(c, 'POST', url, { ...NEXT_CLOSE_REQUEST, assumedNextClose });
      expect(bad.statusCode, assumedNextClose).toBe(400);
      expect(bad.json().error.details[0].field).toBe('assumedNextClose');
    }
    const provisional = await call(c, 'POST', url, readExample('invalid-provisional-scenario.json'));
    expect(provisional.statusCode).toBe(400);
    for (const patch of [{ period: 1 }, { period: 501 }, { assumedNextClose: '1e5' }, { assumedNextClose: 101 }, { extra: true }]) {
      expect((await call(c, 'POST', url, { ...NEXT_CLOSE_REQUEST, ...patch })).statusCode, JSON.stringify(patch)).toBe(400);
    }
    expect(evaluationCount()).toBe(n);
  });

  it('an anchor without enough history is stored as insufficient_data, not as a failed predicate', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    // bar_005 with N=20: S needs 19 closes ending at bar_005, only 5 exist
    const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, { ...NEXT_CLOSE_REQUEST, anchorBarId: 'bar_005' });
    expect(res.statusCode).toBe(200);
    const body = NextCloseEvaluationResponse.parse(res.json());
    expect(body.status).toBe('insufficient_data');
    expect(body.evidence[0]!.status).toBe('insufficient_data');
    expect(body.scenario.boundary).toBeNull();
    // only the assumed price is a known operand
    expect(body.evidence[0]!.operands.map((o) => o.name)).toEqual(['assumedNextClose']);
  });
});

describe('return and prior-high rule families through the API (S3)', () => {
  it('prior-high break excludes the current high: bar_021 close 102 > max(101, 101, 101) although its high is 103 (TC-005)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, {
      kind: 'query',
      query: { kind: 'prior_high_break', lookback: 3 },
      scope: { fromBarId: 'bar_021', toBarId: 'bar_021' },
    });
    expect(res.statusCode).toBe(200);
    const body = QueryEvaluationResponse.parse(res.json());
    expect(body.status).toBe('complete');
    expect(body.summary).toEqual({ endpoints: 1, evaluated: 1, matches: 1, noMatch: 0, insufficient: 0, unavailable: 0 });
    expect(body.evidence[0]).toMatchObject({
      status: 'match',
      formulaId: 'prior_high_break_v1',
      inputBarIds: ['bar_018', 'bar_019', 'bar_020', 'bar_021'],
      operands: [
        { name: 'priorHigh', value: '101.00', unit: 'USD' },
        { name: 'currentClose', value: '102.00', unit: 'USD' },
      ],
      result: null,
    });
  });

  it('return over 20 intervals uses 21 closes and is strict: R = 100·(102−100)/100 = 2', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const evaluate = (thresholdPct: string, direction: 'up' | 'down', intervals: number, barId: string) =>
      call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, {
        kind: 'query',
        query: { kind: 'return', intervals, direction, thresholdPct },
        scope: { fromBarId: barId, toBarId: barId },
      });

    // threshold 2: 100·(102−100) = 200 vs 2·100 = 200 → not greater → no_match, so no evidence, but evaluated
    const eq = QueryEvaluationResponse.parse((await evaluate('2', 'up', 20, 'bar_021')).json());
    expect(eq.status).toBe('complete');
    expect(eq.evidence).toEqual([]);
    expect(eq.summary).toMatchObject({ evaluated: 1, matches: 0, noMatch: 1 });

    // threshold 1.99 → match, with the percentage stored as the evidence result
    const m = QueryEvaluationResponse.parse((await evaluate('1.99', 'up', 20, 'bar_021')).json());
    const e = m.evidence[0]!;
    expect(e.formulaId).toBe('return_up_v1');
    expect(e.inputBarIds).toHaveLength(21);
    expect(e.inputBarIds[0]).toBe('bar_001');
    expect(e.result).toEqual({ value: '2', unit: '%' });
    expect(Object.fromEntries(e.operands.map((o) => [o.name, o.value]))).toEqual({ baselineClose: '100.00', currentClose: '102.00', returnPct: '2', thresholdPct: '1.99' });
    // the stored evidence row carries the same result
    expect((await call(c, 'GET', `/api/v1/evidence/${e.id}`)).json().evidence.result).toEqual({ value: '2', unit: '%' });

    // down over 1 interval at bar_020: 100 → 99 is −1 < −0.5 → match
    const down = QueryEvaluationResponse.parse((await evaluate('0.5', 'down', 1, 'bar_020')).json());
    expect(down.evidence[0]).toMatchObject({ formulaId: 'return_down_v1', result: { value: '-1', unit: '%' } });

    // 21 intervals need 22 closes: the snapshot has 21 → insufficient, never no_match
    const short = QueryEvaluationResponse.parse((await evaluate('0', 'up', 21, 'bar_021')).json());
    expect(short.status).toBe('insufficient_data');
    expect(short.summary).toMatchObject({ insufficient: 1, evaluated: 0 });
  });

  it('a zero baseline is unavailable (TC-004)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, fixtureBars('z', ['0', '5']));
    const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, {
      kind: 'query',
      query: { kind: 'return', intervals: 1, direction: 'up', thresholdPct: '0' },
      scope: { fromBarId: 'z002', toBarId: 'z002' },
    });
    const body = QueryEvaluationResponse.parse(res.json());
    expect(body.status).toBe('unavailable');
    expect(body.summary).toMatchObject({ unavailable: 1, matches: 0 });
  });

  it('a negative threshold is rejected (examples/invalid-negative-threshold.json)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const res = await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, {
      kind: 'query',
      query: { kind: 'return', intervals: 1, direction: 'down', thresholdPct: '-3' },
      scope: { fromBarId: 'bar_021', toBarId: 'bar_021' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('outcomes: what happened after each match', () => {
  // o001..o006 closes 100, 125, 100, 150, 120, 150. Return up over 1 interval with threshold 0 matches
  // o002 (125 > 100), o004 (150 > 100) and o006 (150 > 120); o003/o005 fall; o001 has no baseline.
  const BARS = fixtureBars('o', ['100', '125', '100', '150', '120', '150']);
  const RULE = { kind: 'query', query: { kind: 'return', intervals: 1, direction: 'up', thresholdPct: '0' }, scope: { fromBarId: 'o001', toBarId: 'o006' } };

  async function setup() {
    const c = await newClient();
    const snap = await snapshotOf(c, BARS);
    const ev = QueryEvaluationResponse.parse((await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, RULE)).json());
    return { c, snap, ev };
  }

  it('hand-calculated forward returns and horizon summaries', async () => {
    const { c, snap, ev } = await setup();
    expect(ev.summary).toEqual({ endpoints: 6, evaluated: 5, matches: 3, noMatch: 2, insufficient: 1, unavailable: 0 });
    expect(ev.evidence.map((e) => e.inputBarIds.at(-1))).toEqual(['o002', 'o004', 'o006']);

    const res = await call(c, 'GET', `/api/v1/evaluations/${ev.evaluationId}/outcomes?horizons=2,1`);
    expect(res.statusCode).toBe(200);
    const body = OutcomesResponse.parse(res.json());
    expect(body).toMatchObject({ evaluationId: ev.evaluationId, snapshotId: snap.id, engineVersion: ENGINE_VERSION, note: 'Observed in the frozen snapshot after each match. Not a forecast.' });
    // h=1: 125→100 = −20, 150→120 = −20, o006 has no next bar → insufficient
    // h=2: 125→150 = +20, 150→150 = 0,   o006 → insufficient
    expect(body.endpoints).toEqual([
      { evidenceId: ev.evidence[0]!.id, endpointBarId: 'o002', returns: [{ bars: 1, status: 'observed', toBarId: 'o003', returnPct: '-20' }, { bars: 2, status: 'observed', toBarId: 'o004', returnPct: '20' }] },
      { evidenceId: ev.evidence[1]!.id, endpointBarId: 'o004', returns: [{ bars: 1, status: 'observed', toBarId: 'o005', returnPct: '-20' }, { bars: 2, status: 'observed', toBarId: 'o006', returnPct: '0' }] },
      { evidenceId: ev.evidence[2]!.id, endpointBarId: 'o006', returns: [{ bars: 1, status: 'insufficient_data', toBarId: null, returnPct: null }, { bars: 2, status: 'insufficient_data', toBarId: null, returnPct: null }] },
    ]);
    // medians: h=1 (−20, −20) → −20; h=2 (0, 20) → 10
    expect(body.horizons).toEqual([
      { bars: 1, matches: 3, observed: 2, higher: 0, lower: 2, unchanged: 0, insufficient: 1, unavailable: 0, medianReturnPct: '-20', meanReturnPct: '-20' },
      { bars: 2, matches: 3, observed: 2, higher: 1, lower: 0, unchanged: 1, insufficient: 1, unavailable: 0, medianReturnPct: '10', meanReturnPct: '10' },
    ]);
  });

  it('defaults to 5,10,20 bars; horizons beyond the snapshot are insufficient, never zero', async () => {
    const { c, ev } = await setup();
    const body = OutcomesResponse.parse((await call(c, 'GET', `/api/v1/evaluations/${ev.evaluationId}/outcomes`)).json());
    expect(body.horizons.map((h) => [h.bars, h.observed, h.insufficient, h.medianReturnPct])).toEqual([
      [5, 0, 3, null],
      [10, 0, 3, null],
      [20, 0, 3, null],
    ]);
  });

  it('validates horizons', async () => {
    const { c, ev } = await setup();
    const url = (q: string) => `/api/v1/evaluations/${ev.evaluationId}/outcomes?horizons=${q}`;
    for (const bad of ['0', '501', '1,2,3,4,5,6', 'abc', '1,,2', '-1', '']) {
      const res = await call(c, 'GET', url(bad));
      expect(res.statusCode, bad).toBe(400);
      expect(res.json().error.code).toBe('INVALID_REQUEST');
    }
    // duplicates collapse
    expect(OutcomesResponse.parse((await call(c, 'GET', url('1,1'))).json()).horizons.map((h) => h.bars)).toEqual([1]);
  });

  it('over the stored-match cap the NEWEST matches are kept; the summary keeps the total and the outcomes note says so', async () => {
    // t001..t030 alternate 100, 101: a 1-interval up return over threshold 0 matches t002, t004, ..., t030 (15 matches).
    const bars = fixtureBars('t', Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? '100' : '101')));
    const c = await newClient();
    const snap = await snapshotOf(c, bars);
    const owner = (db.prepare('SELECT owner_session_id AS o FROM snapshots WHERE id = ?').get(snap.id) as { o: string }).o;
    const capped = new EvaluationService(db, services.snapshots, { maxStoredMatches: 5 });
    const ev = capped.evaluate(owner, snap.id, { kind: 'query', query: { kind: 'return', intervals: 1, direction: 'up', thresholdPct: '0' }, scope: { fromBarId: 't001', toBarId: 't030' } }, 'req_cap');
    expect(ev.summary).toEqual({ endpoints: 30, evaluated: 29, matches: 15, noMatch: 14, insufficient: 1, unavailable: 0 });
    expect(ev.reasons).toContain('MATCH_EVIDENCE_TRUNCATED');
    // The newest five, oldest first: the latest match (the one the chart selects) is always among them.
    expect(ev.evidence.map((e) => e.inputBarIds.at(-1))).toEqual(['t022', 't024', 't026', 't028', 't030']);
    const outcomes = capped.outcomes(owner, ev.evaluationId, 'req_out', [1]);
    expect(outcomes.endpoints.map((e) => e.endpointBarId)).toEqual(['t022', 't024', 't026', 't028', 't030']);
    expect(outcomes.note).toBe('Observed in the frozen snapshot after each match. Not a forecast. Covers the newest 5 stored matches of 15.');
    // Each kept match moved 101 -> 100 one bar later (t030 has no next bar).
    expect(outcomes.horizons).toEqual([{ bars: 1, matches: 5, observed: 4, higher: 0, lower: 4, unchanged: 0, insufficient: 1, unavailable: 0, medianReturnPct: expect.any(String), meanReturnPct: expect.any(String) }]);
    // Results stored by trace-engine-0.1.0 kept the FIRST matches and stay readable by id: their note says "first".
    // (Stored evaluations are immutable, so the old result is a copy stored under that engine version.)
    const legacyId = 'evl_legacy_engine_010';
    db.prepare(
      "INSERT INTO evaluations (id, owner_session_id, primary_snapshot_id, operation, query_hash, engine_version, status, request_json, response_json, created_at) SELECT ?, owner_session_id, primary_snapshot_id, operation, query_hash, 'trace-engine-0.1.0', status, request_json, json_set(response_json, '$.engineVersion', 'trace-engine-0.1.0', '$.evaluationId', ?), created_at FROM evaluations WHERE id = ?",
    ).run(legacyId, legacyId, ev.evaluationId);
    expect(capped.outcomes(owner, legacyId, 'req_out_old', [1]).note).toBe('Observed in the frozen snapshot after each match. Not a forecast. Covers the first 5 stored matches of 15.');
  });

  it('a next_close evaluation has no observed matches: 422 UNSUPPORTED_OPERATION', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const nc = (await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, NEXT_CLOSE_REQUEST)).json();
    const res = await call(c, 'GET', `/api/v1/evaluations/${nc.evaluationId}/outcomes`);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('UNSUPPORTED_OPERATION');
  });
});

describe('identity, determinism, immutability and isolation', () => {
  it('the same normalized operation returns the same stored evaluation (defaults and pagination excluded)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const url = `/api/v1/snapshots/${snap.id}/evaluate`;
    const rule = { kind: 'query', query: { kind: 'prior_high_break', lookback: 3 }, scope: { fromBarId: 'bar_001', toBarId: 'bar_021' } };

    const first = (await call(c, 'POST', url, rule)).json() as QueryEvaluationResponse;
    const n = evaluationCount();
    const explicit = (await call(c, 'POST', url, { ...rule, barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window', limit: 7 })).json() as QueryEvaluationResponse;
    expect(explicit.evaluationId).toBe(first.evaluationId);
    expect(explicit.queryHash).toBe(first.queryHash);
    expect(explicit.evidence).toEqual(first.evidence.slice(0, 7));
    expect(evaluationCount()).toBe(n);

    const nc1 = (await call(c, 'POST', url, { kind: 'next_close', anchorBarId: 'bar_021', period: 20, assumedNextClose: '101.00' })).json();
    const nc2 = (await call(c, 'POST', url, NEXT_CLOSE_REQUEST)).json();
    expect(nc2.evaluationId).toBe(nc1.evaluationId);
    expect(nc2.evidence).toEqual(nc1.evidence);
    expect(nc2.requestId).not.toBe(nc1.requestId);

    // A different policy is a different mathematical request.
    const loose = (await call(c, 'POST', url, { ...rule, gapPolicy: 'available_bars' })).json() as QueryEvaluationResponse;
    expect(loose.queryHash).not.toBe(first.queryHash);
    expect(loose.reasons).toContain('COVERAGE_NOT_ASSERTED');
  });

  it('stored evaluations and evidence cannot be updated, and later live corrections do not change them (TC-010)', async () => {
    const c = await newClient();
    const snap = await snapshotOf(c, DOCS_BARS);
    const nc = (await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, NEXT_CLOSE_REQUEST)).json() as NextCloseEvaluationResponse;
    expect(() => db.prepare('UPDATE evaluations SET status = ? WHERE id = ?').run('partial', nc.evaluationId)).toThrow(/immutable/);
    expect(() => db.prepare('UPDATE evidence SET payload_json = ? WHERE id = ?').run('{}', nc.evidence[0]!.id)).toThrow(/immutable/);

    const buf = market.get(SYNTHETIC_IDENTITY.seriesKey)!;
    const last = buf.last()!;
    buf.upsert([{ ...last, close: '50.00' }], 'correction');
    const again = (await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, NEXT_CLOSE_REQUEST)).json() as NextCloseEvaluationResponse;
    expect(again.evaluationId).toBe(nc.evaluationId);
    expect(again.scenario).toEqual(nc.scenario);
  });

  it('another session gets non-disclosing 404s for evaluations, outcomes, evidence and snapshots (TC-012)', async () => {
    const a = await newClient();
    const b = await newClient();
    const snap = await snapshotOf(a, DOCS_BARS);
    const rule = (await call(a, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, { kind: 'query', query: { kind: 'prior_high_break', lookback: 3 }, scope: { fromBarId: 'bar_021', toBarId: 'bar_021' } })).json() as QueryEvaluationResponse;
    const nc = (await call(a, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, NEXT_CLOSE_REQUEST)).json() as NextCloseEvaluationResponse;

    const unknown = await call(b, 'GET', '/api/v1/evaluations/evl_doesnotexist');
    for (const url of [
      `/api/v1/evaluations/${rule.evaluationId}`,
      `/api/v1/evaluations/${nc.evaluationId}`,
      `/api/v1/evaluations/${rule.evaluationId}/outcomes`,
      `/api/v1/evidence/${rule.evidence[0]!.id}`,
      `/api/v1/evidence/${nc.evidence[0]!.id}`,
    ]) {
      const res = await call(b, 'GET', url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    }
    // Same answer shape as a nonexistent id: nothing reveals that the resource exists.
    expect(unknown.json().error.message).toBe((await call(b, 'GET', `/api/v1/evaluations/${nc.evaluationId}`)).json().error.message);
    const foreign = await call(b, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, NEXT_CLOSE_REQUEST);
    expect(foreign.statusCode).toBe(404);
    // The owner still reads both.
    expect((await call(a, 'GET', `/api/v1/evaluations/${nc.evaluationId}`)).statusCode).toBe(200);
    expect((await call(a, 'GET', `/api/v1/evaluations/${rule.evaluationId}/outcomes`)).statusCode).toBe(200);
  });

  it('evaluate() overloads give agent callers the exact response type for each kind (compile-time check)', () => {
    // Never called: `tsc -p apps/api` fails if a typed body stops narrowing the return type.
    const typed = (s: EvaluationService): [QueryEvaluationResponse, NextCloseEvaluationResponse] => [
      s.evaluate('ses', 'snp', { kind: 'query', query: { kind: 'return', intervals: 5, direction: 'up', thresholdPct: '1' }, scope: { fromBarId: 'a', toBarId: 'b' } }, 'req'),
      s.evaluate('ses', 'snp', { kind: 'next_close', anchorBarId: 'a', period: 20, assumedNextClose: '101' }, 'req'),
    ];
    expect(typeof typed).toBe('function');
  });

  it('server results equal the shared engine on the same frozen bars (TC-026)', async () => {
    const { evaluateQuery } = await import('@trace/engine');
    const c = await newClient();
    // a wavy synthetic path with exact cents: crosses, breaks and returns in both directions
    const closes = Array.from({ length: 120 }, (_, i) => new D(100).plus(new D(Math.round(800 * Math.sin(i / 6) + 300 * Math.sin(i / 2.3))).div(100)).toFixed(2));
    const bars = fixtureBars('w', closes);
    const snap = await snapshotOf(c, bars);
    const scope = { fromBarId: 'w001', toBarId: 'w120' };
    const queries = [
      { kind: 'sma_cross', period: 10, direction: 'up' },
      { kind: 'sma_cross', period: 10, direction: 'down' },
      { kind: 'return', intervals: 3, direction: 'up', thresholdPct: '1.5' },
      { kind: 'return', intervals: 3, direction: 'down', thresholdPct: '1.5' },
      { kind: 'prior_high_break', lookback: 8 },
    ] as const;
    for (const query of queries) {
      const body = QueryEvaluationResponse.parse((await call(c, 'POST', `/api/v1/snapshots/${snap.id}/evaluate`, { kind: 'query', query, scope, limit: 200 })).json());
      const local = evaluateQuery({ bars, query, scope: { fromIndex: 0, toIndex: 119 }, policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' }, unit: 'USD' });
      expect(body.status, query.kind).toBe(local.status);
      expect(body.summary).toEqual(local.summary);
      const matches = local.endpoints.filter((e) => e.status === 'match');
      expect(matches.length, `${query.kind} should match somewhere`).toBeGreaterThan(0);
      expect(body.evidence.map((e: Evidence) => [e.inputBarIds, e.operands, e.formulaId, e.result])).toEqual(matches.map((e) => [e.inputBarIds, e.operands, e.formulaId, e.result ?? null]));
    }
  });
});
