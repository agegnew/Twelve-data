// Abuse limits of the public deployment: engine work budgets and the engine gate, storage caps, share-link and
// Twelve Data credit budgets. Expected numbers are worked out by hand in the comments, not read from the code.
import { emptyView, type Snapshot } from '@trace/contracts';
import type { FastifyInstance } from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertDescribeBudget, describeLive, describeWork, parseIndicators } from '../src/agentApi.ts';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { defaultEngineGate, EngineGate, RateLimiter, ReadLimits, STORED_WRITE_LIMITS, StoredWriteBudget, takeAll } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { migrate, openDatabase, PURGE_BATCH_SESSIONS, purgeExpiredSessionsInChunks, startSessionPurge, StorageGuard } from '../src/db.ts';
import { ApiError } from '../src/errors.ts';
import { EvaluationService, RULE_WORK_BUDGET, ruleWork, type QueryEvaluationInput } from '../src/evaluations.ts';
import type { FetchLike } from '../src/market/tdClient.ts';
import { MAX_SNAPSHOTS_PER_SESSION, SnapshotService } from '../src/snapshots.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import { twelveDataSeriesKey } from '../src/market/twelveDataFeed.ts';

const ORIGIN = 'http://localhost:5173';
const KEY = SYNTHETIC_IDENTITY.seriesKey;
/** Where the file-backed database test writes (removed afterwards). */
const SCRATCH_BASE = process.env.TRACE_TEST_SCRATCH ?? tmpdir();
const fixtureConfig = (over: Record<string, string> = {}) =>
  loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000', ...over });
/**
 * An engine gate whose clock never moves: it measures every job as 0 ms, so it never fills and machine load can never
 * refuse work. For tests that are not about the gate (the gate itself is tested with fake clocks below).
 */
const idleGate = () => new EngineGate(500, 1000, () => 0);
/** A fixture app whose engine work is never refused for load (see idleGate). */
const fixtureApp = (over: Record<string, string> = {}) => buildApp(fixtureConfig(over), { engineGate: idleGate() });

function thrown(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected an ApiError');
}

interface Client {
  cookie: string;
  csrf: string;
}
async function newClient(app: FastifyInstance): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken };
}
const call = (app: FastifyInstance, c: Client, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });

/** Captures the last `count` fixture bars (all of them when count exceeds the buffer). */
async function capture(built: BuiltApp, c: Client, count: number) {
  const { app, market } = built;
  const inv = (await call(app, c, 'POST', '/api/v1/investigations', { title: 'Limits', view: emptyView(KEY) })).json().investigation as { id: string };
  const buf = market.get(KEY)!;
  const bars = buf.current();
  const n = Math.min(count, bars.length);
  const range = { fromBarId: bars[bars.length - n]!.id, toBarId: bars[bars.length - 1]!.id };
  const res = await call(app, c, 'POST', `/api/v1/investigations/${inv.id}/snapshots`, {
    expectedViewRevision: 0,
    seriesKey: KEY,
    requestedDataRevision: buf.revision,
    allowNewerRevision: true,
    context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null },
    policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
    cutoffAt: null,
  });
  return { res, inv, range, n, snapshot: res.statusCode === 201 ? (res.json().snapshot as Snapshot) : null };
}

// --------------------------------------------------------------------------------------------- limiter primitives
describe('rate limiter primitives', () => {
  it('peek never consumes; takeAll takes from every budget or from none', () => {
    let t = 0;
    const a = new RateLimiter(2, 1000, () => t);
    const b = new RateLimiter(1, 1000, () => t);
    expect(a.peek('k')).toBe(true);
    expect(takeAll([[a, 'k'], [b, 'k']])).toBe(-1); // a 1/2, b 1/1
    expect(takeAll([[a, 'k'], [b, 'k']])).toBe(1); // b refuses; a is not charged
    expect(a.peek('k')).toBe(true);
    expect(a.take('k')).toBe(true); // a 2/2
    expect(a.peek('k')).toBe(false);
    expect(a.retryAfterSeconds('k')).toBe(1);
    t = 1000;
    expect(takeAll([[a, 'k'], [b, 'k']])).toBe(-1); // both windows rolled over
  });

  it('takes and peeks several units at once (bytes), and refunds only within the current window', () => {
    let t = 0;
    const bytes = new RateLimiter(100, 1000, () => t);
    expect(bytes.peek('a', 100)).toBe(true);
    expect(bytes.peek('a', 101)).toBe(false);
    expect(takeAll([[bytes, 'a', 60]])).toBe(-1); // 60/100
    expect(takeAll([[bytes, 'a', 41]])).toBe(0); // 101 > 100: refused, nothing counted
    expect(bytes.peek('a', 40)).toBe(true);
    bytes.refund('a', 50); // 10/100
    expect(bytes.peek('a', 90)).toBe(true);
    expect(bytes.peek('a', 91)).toBe(false);
    bytes.refund('a', 500); // never below zero
    expect(bytes.peek('a', 100)).toBe(true);
    t = 1000; // window over: a refund changes nothing
    bytes.refund('a', 10);
    expect(bytes.take('a', 100)).toBe(true);
  });

  it('when full, drops expired windows instead of every key, and never resets live counters wholesale', () => {
    let t = 0;
    const limiter = new RateLimiter(1, 1000, () => t, 4);
    limiter.take('old1');
    limiter.take('old2');
    t = 600;
    limiter.take('live1');
    limiter.take('live2'); // 4 keys: the cap
    t = 1100; // old1 and old2 have ended; live1 and live2 run until 1600
    expect(limiter.take('new')).toBe(true);
    expect(limiter.size()).toBe(3); // live1, live2, new
    // The live keys kept their counts: a second take in the same window is still refused.
    expect(limiter.take('live1')).toBe(false);
    expect(limiter.take('live2')).toBe(false);
    // Every window still live and the cap reached: the oldest are dropped down to 3/4 of the cap (3), not all.
    limiter.take('new2'); // 4 keys: live1, live2, new, new2
    expect(limiter.take('new3')).toBe(true); // drops live1 (the oldest), then adds new3
    expect(limiter.size()).toBe(4);
    expect(limiter.take('new2')).toBe(false); // newer keys keep their counts
    expect(limiter.take('live2')).toBe(false);
    expect(limiter.take('live1')).toBe(true); // only the dropped key starts over
  });

  it('holds keys in window order: a restarted window moves to the back, so eviction drops the oldest windows first', () => {
    let t = 0;
    const limiter = new RateLimiter(1, 1000, () => t, 4);
    limiter.take('a'); // window 0..1000
    t = 100;
    limiter.take('b'); // 100..1100
    t = 200;
    limiter.take('c'); // 200..1200
    t = 300;
    limiter.take('d'); // 300..1300: the cap
    t = 1000;
    expect(limiter.take('a')).toBe(true); // a's window ended: it starts 1000..2000 and moves behind d
    t = 1150; // b has ended; c, d and a are live
    expect(limiter.take('e')).toBe(true); // drops only b (the expired front), then adds e
    expect(limiter.size()).toBe(4);
    expect(limiter.take('c')).toBe(false); // live counters kept
    t = 1160; // nothing has ended: the oldest live window (c) is dropped down to 3/4 of the cap, never a's newer one
    expect(limiter.take('f')).toBe(true);
    expect(limiter.size()).toBe(4); // d, a, e, f
    expect(limiter.take('a')).toBe(false); // a kept its count (with insertion order it would have been dropped first)
    expect(limiter.take('d')).toBe(false);
    expect(limiter.take('c')).toBe(true); // only c started over
  });

  it('under steady churn at the cap each new key removes only the windows that have ended', () => {
    // One key per ms with a 1,000 ms window and a cap of 1,000 keys: from t = 1,000 on, exactly one window ends per new
    // key. Every take then drops that one key and nothing else: the map stays at the cap and no live counter resets.
    let t = 0;
    const limiter = new RateLimiter(1, 1000, () => t, 1000);
    for (; t < 1000; t++) limiter.take(`k${t}`);
    expect(limiter.size()).toBe(1000);
    for (; t < 5000; t++) {
      expect(limiter.take(`k${t}`)).toBe(true);
      expect(limiter.size()).toBe(1000);
    }
    // The newest 999 keys still hold their counts.
    expect(limiter.take('k4001')).toBe(false);
    expect(limiter.take('k4999')).toBe(false);
  });

  it('share reads are counted per link and per (link, address), never against the owner session', () => {
    const limits = new ReadLimits(2, 3, 2);
    const owner = { sessionId: 'ses_owner' };
    const viaShare = { sessionId: 'ses_owner', share: { shareId: 'shr_1', ownerSessionId: 'ses_owner', snapshotId: 'snp_1', expiresAt: '2099-01-01T00:00:00Z' } };
    expect(limits.take(viaShare, '10.0.0.1')).toBe(true);
    expect(limits.take(viaShare, '10.0.0.1')).toBe(true);
    expect(limits.take(viaShare, '10.0.0.1')).toBe(false); // 2 per (link, address)
    expect(limits.take(viaShare, '10.0.0.2')).toBe(true); // link total 3
    expect(limits.take(viaShare, '10.0.0.3')).toBe(false); // link total reached
    expect(limits.take(owner, '10.0.0.1')).toBe(true);
    expect(limits.take(owner, '10.0.0.1')).toBe(true);
    expect(limits.take(owner, '10.0.0.1')).toBe(false);
  });
});

describe('EngineGate (duty cycle on the event loop)', () => {
  it('admits work until the bucket holds budgetMs, drains budgetMs per windowMs, and reports Retry-After', () => {
    let t = 0;
    const gate = new EngineGate(100, 1000, () => t); // drains 0.1 ms of work per ms
    gate.admit();
    gate.charge(60);
    gate.admit(); // 60 < 100
    gate.charge(50); // 110
    const e = thrown(() => gate.admit());
    expect(e.code).toBe('RATE_LIMITED');
    // (110 - 100) / 0.1 = 100 ms (+1) until admission: rounded up to 1 s.
    expect(e.extra.retryAfterSeconds).toBe(1);
    t = 100; // drained 10 -> 100: still full
    expect(() => gate.admit()).toThrow(ApiError);
    t = 101; // 99.9
    gate.admit();
    expect(gate.stats().refused).toBe(2);
  });

  it('run charges the measured time, also when the work throws, and never starts work while full', () => {
    let t = 0;
    const gate = new EngineGate(100, 1000, () => t);
    expect(gate.run(() => ((t += 40), 'ok'))).toBe('ok');
    expect(gate.stats().levelMs).toBe(40);
    expect(() =>
      gate.run(() => {
        t += 70; // 40 - 7 (drained) + 70 = 103
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(gate.stats().levelMs).toBeCloseTo(103, 9);
    const fn = vi.fn(() => 1);
    expect(() => gate.run(fn)).toThrow(ApiError);
    expect(fn).not.toHaveBeenCalled();
  });

  it('the default gate admits about 1 s of back-to-back work from idle, then half of the wall clock', () => {
    const def = defaultEngineGate();
    expect([def.budgetMs, def.windowMs]).toEqual([500, 1000]);
    let t = 0;
    const gate = new EngineGate(def.budgetMs, def.windowMs, () => t);
    // 50 ms jobs back to back. The first adds 50 (nothing to drain yet); each later one adds 50 and drains 25 while it
    // runs: level after k jobs = 50 + 25(k - 1), which reaches 500 at k = 19. So 19 jobs (950 ms) run, the 20th waits.
    let admitted = 0;
    for (;;) {
      try {
        gate.run(() => (t += 50));
        admitted++;
      } catch (err) {
        expect((err as ApiError).code).toBe('RATE_LIMITED');
        break;
      }
    }
    expect(admitted).toBe(19);
    expect(t).toBe(950);
    // Afterwards one 50 ms job per 100 ms of wall time: 50 % duty.
    t += 100; // drains 50: 450
    gate.run(() => (t += 50)); // drains 25 more, adds 50: 475
    expect(gate.stats().levelMs).toBeCloseTo(475, 9);
  });
});

// --------------------------------------------------------------------------------------------- work budgets
describe('per-request work budgets (hand-computed)', () => {
  it('ruleWork is linear: the bars in scope plus the warm-up bars before them that exist', () => {
    // SMA 200 over indices 0..1999: 2,000 endpoints, no bar before index 0 to warm up with.
    expect(ruleWork({ kind: 'sma_cross', period: 200, direction: 'up' }, 0, 1999)).toEqual({ units: 2000, lookback: 200, endpoints: 2000, warmup: 0 });
    // Return over 400 intervals, scope 1000..1999: 1,000 endpoints + 400 earlier closes = 1,400.
    expect(ruleWork({ kind: 'return', intervals: 400, direction: 'up', thresholdPct: '0' }, 1000, 1999).units).toBe(1400);
    // Prior high 500 over 300..4999: 4,700 endpoints + the 300 bars that exist before them = 5,000.
    expect(ruleWork({ kind: 'prior_high_break', lookback: 500 }, 300, 4999)).toEqual({ units: 5000, lookback: 500, endpoints: 4700, warmup: 300 });
    // The bars read never exceed the snapshot, so every request within the 5,000-bar cap fits the 10,000 budget.
    expect(RULE_WORK_BUDGET).toBeGreaterThanOrEqual(5000 + 500);
  });

  it('describeWork is linear: facts plus one weighted pass per series (SMA 1, EMA 2, RSI 9, Bollinger 10)', () => {
    // Defaults on 5,000 bars: (12 facts + 1 sma + 9 rsi) * 5000 + 20 (SMA warm-up) = 110,020.
    expect(describeWork(5000, parseIndicators(undefined))).toBe(110_020);
    // bb:100 on 200 bars (facts use SMA 20): (12 + 10) * 200 + 20 = 4,420.
    expect(describeWork(200, parseIndicators('bb:100:2'))).toBe(4_420);
    // sma:200 on 2,000 bars: (12 + 1) * 2000 + 200 = 26,200: far within the budget (it was refused before).
    expect(describeWork(2000, parseIndicators('sma:200'))).toBe(26_200);
    expect(() => assertDescribeBudget(2000, parseIndicators('sma:200'))).not.toThrow();
    expect(() => assertDescribeBudget(5000, parseIndicators('sma:50'))).not.toThrow();
    // An EMA is computed twice (series and ledger fact), and so is every RSI but the facts RSI (the first one):
    // (12 + 2*2 + 9 + 2*9) * 1000 + 20 = 43,020.
    expect(describeWork(1000, parseIndicators('ema:50,rsi:14,rsi:7'))).toBe(43_020);
    // Five long Bollinger bands over 5,000 bars: (12 + 5*10) * 5000 + 20 = 310,020, over the 250,000 budget.
    // The largest n that fits: 62n + 20 <= 250,000  =>  n <= 249,980 / 62 = 4031.9  =>  4031.
    const bands = parseIndicators('bb:500:2,bb:499:2,bb:498:2,bb:497:2,bb:496:2');
    const e = thrown(() => assertDescribeBudget(5000, bands));
    expect(e.code).toBe('UNSUPPORTED_OPERATION');
    expect(e.status).toBe(422);
    expect(e.message).toContain('310,020');
    expect(e.message).toContain('bars=4031 ');
    expect(() => assertDescribeBudget(4031, bands)).not.toThrow();
    expect(() => assertDescribeBudget(4032, bands)).toThrow(ApiError);
  });

  it('parseIndicators canonicalises k so equal Bollinger requests are one indicator', () => {
    expect(parseIndicators('bb:20:2.0')).toEqual([{ kind: 'bbands', period: 20, k: '2' }]);
    expect(parseIndicators('bb:20')).toEqual([{ kind: 'bbands', period: 20, k: '2' }]);
    expect(parseIndicators('bb:20:2,bb:20:2.00,BB:20:02,bb:20:2.5,bb:20:2.50')).toEqual([
      { kind: 'bbands', period: 20, k: '2' },
      { kind: 'bbands', period: 20, k: '2.5' },
    ]);
  });
});

describe('engine work on the public and snapshot routes', () => {
  // A fresh app (and engine gate) per test: engine time spent by one test never makes another one's request wait.
  let built: BuiltApp;
  beforeEach(async () => {
    built = await buildApp(fixtureConfig());
    await built.app.ready();
  }, 30_000);
  afterEach(async () => {
    await built.app.close();
  }, 30_000);

  it('variants of the same indicators share one cached description; only fresh work passes the gate', () => {
    const { market } = built;
    const buf = market.get(KEY)!;
    const revision = buf.revision;
    const first = describeLive(market, buf, { bars: 57, indicators: parseIndicators('bb:20:2.0,sma:10') }, 'http://localhost');
    const again = describeLive(market, buf, { bars: 57, indicators: parseIndicators('BB:20:2.000,sma:10') }, 'http://localhost');
    // Bollinger keys are the engine's fact prefix (bb20 for k = 2), the same names the facts ledger uses.
    expect(Object.keys(first.indicators)).toEqual(['bb20', 'sma10']);
    expect((first.indicators.bb20 as { params: unknown }).params).toEqual({ period: 20, k: '2' });
    if (buf.revision !== revision) return; // the fixture ticked in between: nothing below is comparable
    expect(again.indicators).toBe(first.indicators); // the same cached object: computed once

    let t = 0;
    const full = new EngineGate(10, 1000, () => t);
    full.charge(10);
    // A cached description is served while the gate is full; new work is refused with 429 and a Retry-After.
    const cached = describeLive(market, buf, { bars: 57, indicators: parseIndicators('bb:20:2,sma:10'), gate: full }, 'http://localhost');
    expect(cached.contentHash).toBe(first.contentHash);
    const e = thrown(() => describeLive(market, buf, { bars: 58, indicators: parseIndicators('ema:7'), gate: full }, 'http://localhost'));
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.extra.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('GET /snapshots/:id/describe answers SMA 200 over the whole snapshot (refused with 422 before the engine was linear)', async () => {
    const c = await newClient(built.app);
    const { snapshot, n } = await capture(built, c, 2000);
    const res = await call(built.app, c, 'GET', `/api/v1/snapshots/${snapshot!.id}/describe?compact=true&indicators=sma:200`);
    expect(res.statusCode).toBe(200);
    expect(res.json().barCount).toBe(n);
    expect(Object.keys(res.json().indicators)).toEqual(['sma200']);
  }, 30_000);

  it('the public chart computes a repeated request once per data revision', async () => {
    const gate = built.services.engineGate;
    const url = `/api/v1/agent/chart?seriesKey=${KEY}&bars=200&indicators=bb:100:2,bb:99:2.0`;
    const a = await built.app.inject(url);
    expect(a.statusCode).toBe(200);
    const level = gate.stats().levelMs;
    const b = await built.app.inject(url.replace('2.0', '2.00'));
    expect(b.statusCode).toBe(200);
    if (a.json().dataRevision === b.json().dataRevision) {
      expect(b.json().contentHash).toBe(a.json().contentHash);
      expect(gate.stats().levelMs).toBeLessThanOrEqual(level); // nothing new was charged
    }
  });
});

describe('POST /snapshots/:id/evaluate work budget', () => {
  // A fresh app per test with an idle gate: how long the heavy rules take on a loaded machine never refuses them.
  let built: BuiltApp;
  beforeEach(async () => {
    built = await fixtureApp();
    await built.app.ready();
  }, 30_000);
  afterEach(async () => {
    await built.app.close();
  }, 30_000);

  it('runs the long-lookback rules the web offers over the whole snapshot (they were refused with 422 before)', async () => {
    const c = await newClient(built.app);
    const { snapshot, range, n } = await capture(built, c, 2000);
    expect(n).toBeGreaterThan(1000);
    for (const query of [
      { kind: 'prior_high_break', lookback: 500 },
      { kind: 'sma_cross', period: 300, direction: 'up' },
      { kind: 'sma_cross', period: 200, direction: 'up' },
    ]) {
      const res = await call(built.app, c, 'POST', `/api/v1/snapshots/${snapshot!.id}/evaluate`, { kind: 'query', query, scope: range });
      expect(res.statusCode, JSON.stringify(query)).toBe(200);
      expect(res.json().summary.endpoints).toBe(n);
    }
  }, 30_000);

  it('a scope over the (defence-in-depth) budget gets 422 naming the scope that fits, and nothing is stored', async () => {
    const c = await newClient(built.app);
    const { snapshot, n } = await capture(built, c, 2000);
    const frozen = built.services.snapshots.load(ownerOf(built, snapshot!.id), snapshot!.id);
    const svc = new EvaluationService(built.db, built.services.snapshots, { ruleWorkBudget: 1000 });
    const bars = frozen.bars;
    // Prior high 100 over the last 1,000 bars: 1,000 endpoints + 100 warm-up bars = 1,100 > 1,000; 1000 - 100 = 900 fit.
    const over: QueryEvaluationInput = { kind: 'query', query: { kind: 'prior_high_break', lookback: 100 }, scope: { fromBarId: bars[n - 1000]!.id, toBarId: bars[n - 1]!.id } };
    const e = thrown(() => svc.evaluate(ownerOf(built, snapshot!.id), snapshot!.id, over, 'req_over'));
    expect(e.status).toBe(422);
    expect(e.code).toBe('UNSUPPORTED_OPERATION');
    expect(e.message).toContain('about 1,100 bars (1,000 in scope plus 100 of warm-up)');
    expect(e.message).toContain('about 900 bars');
    expect((built.db.prepare('SELECT COUNT(*) AS n FROM evaluations WHERE primary_snapshot_id = ?').get(snapshot!.id) as { n: number }).n).toBe(0);
    const narrowed: QueryEvaluationInput = { ...over, scope: { fromBarId: bars[n - 900]!.id, toBarId: bars[n - 1]!.id } };
    expect(svc.evaluate(ownerOf(built, snapshot!.id), snapshot!.id, narrowed, 'req_fits').summary?.endpoints).toBe(900);
  }, 30_000);
});

const ownerOf = (built: BuiltApp, snapshotId: string) => (built.db.prepare('SELECT owner_session_id AS o FROM snapshots WHERE id = ?').get(snapshotId) as { o: string }).o;

// --------------------------------------------------------------------------------------------- storage caps
describe('storage caps', () => {
  let built: BuiltApp;
  beforeAll(async () => {
    built = await fixtureApp();
    await built.app.ready();
  }, 30_000);
  afterAll(async () => {
    await built.app.close();
  }, 30_000);

  const ownerOf = (snapshotId: string) => (built.db.prepare('SELECT owner_session_id AS o FROM snapshots WHERE id = ?').get(snapshotId) as { o: string }).o;

  it('caps stored evaluations per session; repeating a stored one is still answered', async () => {
    const c = await newClient(built.app);
    const { snapshot, range } = await capture(built, c, 120);
    const owner = ownerOf(snapshot!.id);
    const svc = new EvaluationService(built.db, built.services.snapshots, { maxEvaluationsPerSession: 2 });
    const rule = (thresholdPct: string, scope = range) => ({ kind: 'query', query: { kind: 'return', intervals: 5, direction: 'up', thresholdPct }, scope });
    const first = svc.evaluate(owner, snapshot!.id, rule('0'), 'req_1');
    svc.evaluate(owner, snapshot!.id, rule('0.5'), 'req_2');
    const e = thrown(() => svc.evaluate(owner, snapshot!.id, rule('1'), 'req_3'));
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.extra.retryable).toBe(false);
    expect(e.message).toContain('2 stored');
    // A next_close scenario is a stored evaluation too.
    expect(() => svc.evaluate(owner, snapshot!.id, { kind: 'next_close', anchorBarId: range.toBarId, period: 5, assumedNextClose: '100' }, 'req_4')).toThrow(/Evaluation limit/);
    expect(svc.evaluate(owner, snapshot!.id, rule('0'), 'req_5').evaluationId).toBe(first.evaluationId);
    // Other sessions are unaffected.
    const c2 = await newClient(built.app);
    const other = await capture(built, c2, 60);
    expect(() => svc.evaluate(ownerOf(other.snapshot!.id), other.snapshot!.id, rule('1', other.range), 'req_6')).not.toThrow();
  });

  it('caps stored evidence rows per session before computing anything new', async () => {
    const c = await newClient(built.app);
    const { snapshot, range } = await capture(built, c, 200);
    const owner = ownerOf(snapshot!.id);
    const svc = new EvaluationService(built.db, built.services.snapshots, { maxEvidencePerSession: 5 });
    // Every one-bar rise in the 200 synthetic bars is a match: far more than 5 evidence rows from one evaluation
    // (a single evaluation may cross the cap; the next one is refused).
    const rise: QueryEvaluationInput = { kind: 'query', query: { kind: 'return', intervals: 1, direction: 'up', thresholdPct: '0' }, scope: range };
    const r1 = svc.evaluate(owner, snapshot!.id, rise, 'r1');
    const stored = (built.db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE owner_session_id = ?').get(owner) as { n: number }).n;
    expect(stored).toBe(r1.summary?.matches);
    expect(stored).toBeGreaterThanOrEqual(5);
    const e = thrown(() => svc.evaluate(owner, snapshot!.id, { kind: 'query', query: { kind: 'return', intervals: 2, direction: 'up', thresholdPct: '0' }, scope: range }, 'r2'));
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.message).toContain('Evidence limit');
    expect((built.db.prepare('SELECT COUNT(*) AS n FROM evidence WHERE owner_session_id = ?').get(owner) as { n: number }).n).toBe(stored);
    // Repeating the stored evaluation is still answered.
    expect(svc.evaluate(owner, snapshot!.id, rise, 'r3').evaluationId).toBe(r1.evaluationId);
  });

  it('caps stored snapshots per session (300 by default) with an honest, non-retryable 429', async () => {
    expect(MAX_SNAPSHOTS_PER_SESSION).toBe(300);
    const c = await newClient(built.app);
    const { snapshot, inv, range } = await capture(built, c, 40);
    const owner = ownerOf(snapshot!.id);
    const svc = new SnapshotService(built.db, built.market, built.services.investigations, { maxPerSession: 2 });
    const buf = built.market.get(KEY)!;
    const req = {
      expectedViewRevision: 0,
      seriesKey: KEY,
      requestedDataRevision: buf.revision,
      allowNewerRevision: true,
      context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null },
      policy: { barPolicy: 'ended_provider_reconciled' as const, gapPolicy: 'require_covered_window' as const },
      cutoffAt: null,
    };
    svc.capture(owner, inv.id, req); // second stored snapshot of this session
    const e = thrown(() => svc.capture(owner, inv.id, req));
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.extra.retryable).toBe(false);
    expect(e.message).toContain('2 stored');
  });

  it('a capture from an address over its write budget is refused before the bars are copied and hashed', async () => {
    const c = await newClient(built.app);
    const { snapshot, inv, range } = await capture(built, c, 40);
    const owner = ownerOf(snapshot!.id);
    const writes = new StoredWriteBudget(1024 * 1024 * 1024, () => 0);
    writes.take('snapshot', 'ip:203.0.113.9', 64 * 1024 * 1024); // the address's whole hourly byte budget
    const svc = new SnapshotService(built.db, built.market, built.services.investigations, { writes });
    const buf = built.market.get(KEY)!;
    const req = {
      expectedViewRevision: 0,
      seriesKey: KEY,
      requestedDataRevision: buf.revision,
      allowNewerRevision: true,
      context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null },
      policy: { barPolicy: 'ended_provider_reconciled' as const, gapPolicy: 'require_covered_window' as const },
      cutoffAt: null,
    };
    // The deep copy (JSON round trip) and the content hash both serialise: neither runs for a refused capture.
    const stringify = vi.spyOn(JSON, 'stringify');
    let e: ApiError;
    try {
      e = thrown(() => svc.capture(owner, inv.id, req, '203.0.113.9'));
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.message).toContain('64 MB of new saved data per hour');
    // Another address is unaffected and the refusal counted nothing for it.
    expect(svc.capture(owner, inv.id, req, '198.51.100.9').snapshot.barCount).toBe(40);
  });

  it('StorageGuard counts the database pages that hold data plus the write-ahead log; freed pages count as free', () => {
    mkdirSync(SCRATCH_BASE, { recursive: true });
    const dir = mkdtempSync(join(SCRATCH_BASE, 'trace-limits-'));
    const path = join(dir, 'guard.sqlite');
    const db = openDatabase(path);
    try {
      db.exec('CREATE TABLE t (v TEXT)');
      const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
      for (let i = 0; i < 50; i++) ins.run('x'.repeat(4000));
      const guard = new StorageGuard(db, path, 1024 * 1024 * 1024);
      const pageSize = Number(db.pragma('page_size', { simple: true }));
      const livePages = () => Number(db.pragma('page_count', { simple: true })) - Number(db.pragma('freelist_count', { simple: true }));
      const wal = () => statSync(`${path}-wal`).size;
      expect(wal()).toBeGreaterThan(0);
      expect(guard.usedBytes()).toBe(livePages() * pageSize + wal());
      expect(() => guard.assertWritable('snapshots')).not.toThrow();
      const tiny = new StorageGuard(db, path, 1);
      const e = thrown(() => tiny.assertWritable('snapshots'));
      expect(e.code).toBe('UNSUPPORTED_OPERATION');
      expect(e.message).toContain('new snapshots are paused');
      // Deleted rows leave free pages that SQLite reuses before growing the file: they no longer count as used.
      db.pragma('wal_checkpoint(TRUNCATE)');
      const before = guard.usedBytes();
      db.exec('DELETE FROM t');
      db.pragma('wal_checkpoint(TRUNCATE)');
      expect(Number(db.pragma('freelist_count', { simple: true }))).toBeGreaterThanOrEqual(50);
      expect(guard.usedBytes()).toBe(livePages() * pageSize + wal());
      expect(before - guard.usedBytes()).toBeGreaterThanOrEqual(50 * pageSize);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('past TRACE_MAX_DB_MB new snapshots and evaluations are refused while reads go on', async () => {
    const small = await fixtureApp({ TRACE_MAX_DB_MB: '1' });
    await small.app.ready();
    try {
      const c = await newClient(small.app);
      const first = await capture(small, c, 300);
      expect(first.res.statusCode).toBe(201);
      let refused: Awaited<ReturnType<typeof capture>> | null = null;
      for (let i = 0; i < 10 && !refused; i++) {
        const r = await capture(small, c, 2000);
        if (r.res.statusCode !== 201) refused = r;
      }
      expect(refused).not.toBeNull();
      expect(small.services.storage.usedBytes()).toBeGreaterThanOrEqual(1024 * 1024);
      expect(refused!.res.statusCode).toBe(422);
      expect(refused!.res.json().error).toMatchObject({ code: 'UNSUPPORTED_OPERATION', retryable: false });
      expect(refused!.res.json().error.message).toContain('storage limit');
      const evalRes = await call(small.app, c, 'POST', `/api/v1/snapshots/${first.snapshot!.id}/evaluate`, { kind: 'query', query: { kind: 'sma_cross', period: 5, direction: 'up' }, scope: first.range });
      expect(evalRes.statusCode).toBe(422);
      expect(evalRes.json().error.message).toContain('new evaluations are paused');
      expect((await call(small.app, c, 'GET', `/api/v1/snapshots/${first.snapshot!.id}?limit=10`)).statusCode).toBe(200);
      expect((await small.app.inject(`/api/v1/agent/chart?seriesKey=${KEY}&bars=10`)).statusCode).toBe(200);
    } finally {
      await small.app.close();
    }
  }, 30_000);
});

// --------------------------------------------------------------------------------------------- per-address writes
describe('per-address budget for stored writes', () => {
  it('counts new rows and their bytes per address, all-or-nothing, in hourly and daily windows', () => {
    let t = 0;
    const GiB = 1024 * 1024 * 1024;
    const MiB = 1024 * 1024;
    // A 1 GiB ceiling: one address may add 1/16 (64 MiB) per hour and 1/8 (128 MiB) per day.
    const writes = new StoredWriteBudget(GiB, () => t);
    writes.take('snapshot', 'ip:a', 60 * MiB);
    const e = thrown(() => writes.take('snapshot', 'ip:a', 5 * MiB)); // 65 MiB > 64 MiB
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.message).toContain('64 MB of new saved data per hour');
    expect(e.extra.retryAfterSeconds).toBe(3600);
    writes.take('snapshot', 'ip:a', 4 * MiB); // the refusal counted nothing: exactly 64 MiB now
    expect(() => writes.check('evaluation', 'ip:a')).toThrow(/per hour/); // not even one more byte this hour
    writes.take('evaluation', 'ip:b', 10 * MiB); // other addresses are unaffected
    t = 3_600_000; // second hour: a fresh 64 MiB, but only 64 MiB of the day's 128 MiB are left
    writes.take('snapshot', 'ip:a', 60 * MiB); // day: 124 MiB
    t = 7_200_000; // third hour: the hourly budget is fresh again, the daily one is not
    expect(() => writes.take('evaluation', 'ip:a', 5 * MiB)).toThrow(/128 MB of new saved data per day/);
    writes.take('evaluation', 'ip:a', 4 * MiB); // exactly 128 MiB today
  });

  it('caps new snapshots per address per hour (600) independently of their size', () => {
    // Set above what the byte budget allows for real captures, so everyone behind one venue address is bound by bytes:
    // at TRACE_MAX_DB_MB=8192 that is 512 MiB per hour, over 250 Runs on 5,000-bar series (about 1.9 MB each).
    expect(STORED_WRITE_LIMITS).toMatchObject({ snapshotsPerHour: 600, snapshotsPerDay: 2400, evaluationsPerHour: 1200, evaluationsPerDay: 4800 });
    let t = 0;
    const writes = new StoredWriteBudget(8192 * 1024 * 1024, () => t);
    for (let i = 0; i < 600; i++) writes.take('snapshot', 'ip:a', 1000);
    expect(() => writes.take('snapshot', 'ip:a', 1000)).toThrow(/600 new snapshots per hour/);
    writes.take('evaluation', 'ip:a', 1000); // a different kind has its own count
    t = 3_600_000;
    writes.take('snapshot', 'ip:a', 1000);
  });

  it('the byte budget scales with TRACE_MAX_DB_MB: 8192 gives 512 MiB per hour and 1 GiB per day', () => {
    const MiB = 1024 * 1024;
    let t = 0;
    const writes = new StoredWriteBudget(8192 * MiB, () => t);
    for (let i = 0; i < 4; i++) writes.take('snapshot', 'ip:venue', 128 * MiB); // 512 MiB this hour
    expect(() => writes.check('snapshot', 'ip:venue')).toThrow(/512 MB of new saved data per hour/);
    t = 3_600_000;
    for (let i = 0; i < 4; i++) writes.take('evaluation', 'ip:venue', 128 * MiB); // 1,024 MiB today
    t = 7_200_000; // a fresh hour, but the day's 1 GiB is used
    expect(() => writes.check('evaluation', 'ip:venue')).toThrow(/1024 MB of new saved data per day/);
  });

  it('only an evaluation refusal says a repeat still works (a repeated capture is a new stored snapshot)', () => {
    const writes = new StoredWriteBudget(1024 * 1024 * 1024, () => 0);
    writes.take('snapshot', 'ip:a', 64 * 1024 * 1024); // the whole hourly byte budget
    const snap = thrown(() => writes.check('snapshot', 'ip:a'));
    expect(snap.message).toContain('Everything already saved stays readable.');
    expect(snap.message).not.toMatch(/repeat/i);
    const ev = thrown(() => writes.check('evaluation', 'ip:a'));
    expect(ev.message).toContain('repeating an earlier evaluation still works');
  });

  it('one address cannot fill the database through free sessions: captures from it get 429 while others go on', async () => {
    // TRACE_MAX_DB_MB=64: 1/16 is 4 MiB, under the 8 MiB hourly floor, so one address may add 8 MiB per hour.
    const built = await fixtureApp({ TRACE_MAX_DB_MB: '64' });
    await built.app.ready();
    try {
      const attacker = '203.0.113.50';
      const inject = async (ip: string) => {
        // A fresh session per capture, as a client dodging the per-session caps would do.
        const s = await built.app.inject({ method: 'POST', url: '/api/v1/session', remoteAddress: ip, headers: { origin: ORIGIN } });
        const c = { cookie: String(s.headers['set-cookie']).split(';')[0]!, csrf: s.json().csrfToken as string };
        const h = { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN };
        const inv = (await built.app.inject({ method: 'POST', url: '/api/v1/investigations', remoteAddress: ip, headers: h, payload: { title: 'Fill', view: emptyView(KEY) } })).json().investigation as { id: string };
        const buf = built.market.get(KEY)!;
        const bars = buf.current();
        const range = { fromBarId: bars[0]!.id, toBarId: bars[bars.length - 1]!.id };
        return built.app.inject({
          method: 'POST',
          url: `/api/v1/investigations/${inv.id}/snapshots`,
          remoteAddress: ip,
          headers: h,
          payload: { expectedViewRevision: 0, seriesKey: KEY, requestedDataRevision: buf.revision, allowNewerRevision: true, context: { visibleRange: range, selectedRange: null, searchRange: range, warmupRange: null }, policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' }, cutoffAt: null },
        });
      };
      let refused: Awaited<ReturnType<typeof inject>> | null = null;
      let stored = 0;
      for (let i = 0; i < 25 && !refused; i++) {
        const res = await inject(attacker);
        if (res.statusCode === 201) stored++;
        else refused = res;
      }
      expect(refused).not.toBeNull();
      expect(refused!.statusCode).toBe(429);
      expect(refused!.json().error).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
      expect(refused!.json().error.message).toContain('8 MB of new saved data per hour');
      expect(stored).toBeGreaterThan(0);
      // What the attacker stored stays within its 8 MiB, far below the 64 MiB ceiling; the StorageGuard is untouched.
      const bytes = (built.db.prepare('SELECT COALESCE(SUM(length(payload_json)), 0) AS b FROM snapshots').get() as { b: number }).b;
      expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(built.services.storage.usedBytes()).toBeLessThan(built.services.storage.maxBytes);
      // Another address still captures.
      expect((await inject('198.51.100.60')).statusCode).toBe(201);
    } finally {
      await built.app.close();
    }
  }, 60_000);
});

// --------------------------------------------------------------------------------------------- expired sessions
describe('hourly purge of expired sessions', () => {
  const count = (db: BuiltApp['db'], sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

  it('deletes an expired session and everything it owns once its share links have expired, keeps other sessions, and frees storage', async () => {
    const built = await fixtureApp();
    await built.app.ready();
    try {
      const { app, db } = built;
      const gone = await newClient(app);
      const kept = await newClient(app);
      const made = [] as Array<{ snapshotId: string; owner: string; shareId: string; token: string }>;
      for (const c of [gone, kept]) {
        const { snapshot, inv, range } = await capture(built, c, 600);
        const evalRes = await call(app, c, 'POST', `/api/v1/snapshots/${snapshot!.id}/evaluate`, { kind: 'query', query: { kind: 'return', intervals: 1, direction: 'up', thresholdPct: '0' }, scope: range });
        expect(evalRes.statusCode).toBe(200);
        await call(app, c, 'POST', `/api/v1/snapshots/${snapshot!.id}/evaluate`, { kind: 'next_close', anchorBarId: range.toBarId, period: 5, assumedNextClose: '100' });
        const share = await call(app, c, 'POST', `/api/v1/investigations/${inv.id}/shares`, { target: 'snapshot', snapshotId: snapshot!.id });
        expect(share.statusCode).toBe(201);
        made.push({ snapshotId: snapshot!.id, owner: ownerOf(built, snapshot!.id), shareId: share.json().shareId, token: share.json().token });
      }
      const [g, k] = made as [(typeof made)[0], (typeof made)[0]];
      const owned = (owner: string) => ({
        investigations: count(db, 'SELECT COUNT(*) AS n FROM investigations WHERE owner_session_id = ?', owner),
        versions: count(db, 'SELECT COUNT(*) AS n FROM investigation_versions WHERE owner_session_id = ?', owner),
        snapshots: count(db, 'SELECT COUNT(*) AS n FROM snapshots WHERE owner_session_id = ?', owner),
        evaluations: count(db, 'SELECT COUNT(*) AS n FROM evaluations WHERE owner_session_id = ?', owner),
        inputs: count(db, 'SELECT COUNT(*) AS n FROM evaluation_inputs WHERE owner_session_id = ?', owner),
        evidence: count(db, 'SELECT COUNT(*) AS n FROM evidence WHERE owner_session_id = ?', owner),
        shares: count(db, 'SELECT COUNT(*) AS n FROM share_capabilities WHERE owner_session_id = ?', owner),
        sessions: count(db, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', owner),
      });
      const keptBefore = owned(k.owner);
      expect(owned(g.owner)).toMatchObject({ investigations: 1, snapshots: 1, evaluations: 2, inputs: 2, shares: 1, sessions: 1 });
      expect(owned(g.owner).evidence).toBeGreaterThan(1);

      // Nothing has expired yet: the purge removes nothing.
      expect(await built.purgeExpiredSessions()).toBe(0);
      db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), g.owner);
      // The expired session still owns a share link valid for a day (a link may outlive its session by up to 7 days):
      // it must keep working until its advertised expiresAt, so the session and its data are kept.
      const viaLink = (url: string) => app.inject({ url, headers: { authorization: `Bearer ${g.token}` } });
      expect(await built.purgeExpiredSessions()).toBe(0);
      expect(owned(g.owner)).toMatchObject({ snapshots: 1, evaluations: 2, shares: 1, sessions: 1 });
      expect((await viaLink('/api/v1/shares/resolve')).statusCode).toBe(200);
      expect((await viaLink(`/api/v1/snapshots/${g.snapshotId}?limit=1`)).statusCode).toBe(200);
      // Once the link has expired, the next purge removes the session and everything it owns.
      db.prepare('UPDATE share_capabilities SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), g.shareId);
      expect((await viaLink('/api/v1/shares/resolve')).statusCode).toBe(401);
      const usedBefore = built.services.storage.usedBytes();
      expect(await built.purgeExpiredSessions()).toBe(1);

      expect(owned(g.owner)).toEqual({ investigations: 0, versions: 0, snapshots: 0, evaluations: 0, inputs: 0, evidence: 0, shares: 0, sessions: 0 });
      expect(owned(k.owner)).toEqual(keptBefore);
      // Foreign keys are enforced again and nothing dangles.
      expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      // The freed pages are writable again, so the storage guard sees less in use.
      expect(built.services.storage.usedBytes()).toBeLessThan(usedBefore);
      // The kept session still reads its snapshot; the purged one's share link is gone.
      expect((await call(app, kept, 'GET', `/api/v1/snapshots/${k.snapshotId}?limit=1`)).statusCode).toBe(200);
    } finally {
      await built.app.close();
    }
  }, 30_000);

  it('purges a large session in bounded chunks, with foreign keys enforced and the event loop free between them', async () => {
    const built = await fixtureApp();
    await built.app.ready();
    try {
      const { app, db } = built;
      const c = await newClient(app);
      // Two snapshots of 600 bars, each with a rule that matches every one-bar rise (hundreds of evidence rows).
      const shareIds: string[] = [];
      let owner = '';
      for (let i = 0; i < 2; i++) {
        const { snapshot, inv, range } = await capture(built, c, 600);
        owner = ownerOf(built, snapshot!.id);
        const res = await call(app, c, 'POST', `/api/v1/snapshots/${snapshot!.id}/evaluate`, { kind: 'query', query: { kind: 'return', intervals: 1, direction: 'up', thresholdPct: '0' }, scope: range });
        expect(res.statusCode).toBe(200);
        const share = await call(app, c, 'POST', `/api/v1/investigations/${inv.id}/shares`, { target: 'snapshot', snapshotId: snapshot!.id });
        shareIds.push(share.json().shareId);
      }
      // A revoked link and an expired link do not keep the session.
      expect((await app.inject({ method: 'DELETE', url: `/api/v1/shares/${shareIds[0]}`, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } })).statusCode).toBe(204);
      const past = new Date(Date.now() - 1000).toISOString();
      db.prepare('UPDATE share_capabilities SET expires_at = ? WHERE id = ?').run(past, shareIds[1]);
      db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(past, owner);
      const evidence = count(db, 'SELECT COUNT(*) AS n FROM evidence WHERE owner_session_id = ?', owner);
      expect(evidence).toBeGreaterThan(200);

      // 40 rows (or 1 snapshot) per transaction: the generator pauses after every chunk that deleted something.
      const steps = purgeExpiredSessionsInChunks(db, Date.now, { sessions: 25, rows: 40, snapshots: 1 });
      let pauses = 0;
      let left = evidence;
      for (let r = steps.next(); ; r = steps.next()) {
        if (r.done) {
          expect(r.value).toBe(1);
          break;
        }
        pauses++;
        // Between chunks foreign keys are enforced and the session still exists (it goes last).
        expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1);
        expect(count(db, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', owner)).toBe(1);
        const now = count(db, 'SELECT COUNT(*) AS n FROM evidence WHERE owner_session_id = ?', owner);
        expect(left - now).toBeLessThanOrEqual(40); // never more than one chunk at a time
        left = now;
      }
      // Evidence alone needs ceil(evidence / 40) chunks; the two snapshots one chunk each.
      expect(pauses).toBeGreaterThanOrEqual(Math.ceil(evidence / 40) + 2);
      for (const table of ['investigations', 'investigation_versions', 'snapshots', 'evaluations', 'evaluation_inputs', 'evidence', 'share_capabilities']) {
        expect(count(db, `SELECT COUNT(*) AS n FROM ${table} WHERE owner_session_id = ?`, owner), table).toBe(0);
      }
      expect(count(db, 'SELECT COUNT(*) AS n FROM sessions WHERE id = ?', owner)).toBe(0);
      expect(Number(db.pragma('foreign_keys', { simple: true }))).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      await built.app.close();
    }
  }, 30_000);

  it('runs a minute after start and then every hour, in batches, with timers that never hold the process', async () => {
    // Fake clock and timers; setImmediate stays real, so awaiting runNow() (which joins a run in flight) finishes the
    // batches of a run without depending on how the fake clock schedules them.
    vi.useFakeTimers({ now: Date.parse('2026-12-13T08:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const db = openDatabase(':memory:');
    try {
      migrate(db);
      const add = db.prepare("INSERT INTO sessions (id, token_hash, csrf_hash, created_at, expires_at) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z', ?)");
      const hex = (i: number) => i.toString(16).padStart(64, '0');
      // 30 sessions expire at 08:00:30 (more than one batch of 25) and one at 10:00.
      for (let i = 0; i < 30; i++) add.run(`ses_old${i}`, hex(i), hex(1000 + i), '2026-12-13T08:00:30.000Z');
      add.run('ses_later', hex(99), hex(1099), '2026-12-13T10:00:00.000Z');
      const left = () => (db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;
      const purge = startSessionPurge(db, undefined);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(left()).toBe(31); // not yet
      await vi.advanceTimersByTimeAsync(1_000); // 08:01: the first run starts with one batch of 25
      expect(left()).toBeLessThanOrEqual(31 - PURGE_BATCH_SESSIONS);
      await purge.runNow(); // joins that run: its second batch removes the other 5
      expect(left()).toBe(1);
      await vi.advanceTimersByTimeAsync(3_600_000); // 09:01 (hourly run at 09:00): ses_later has not expired yet
      await purge.runNow();
      expect(left()).toBe(1);
      await vi.advanceTimersByTimeAsync(3_600_000); // 10:01 (hourly run at 10:00)
      expect(left()).toBe(0);
      purge.stop();
      add.run('ses_after_stop', hex(200), hex(1200), '2026-12-13T10:00:00.000Z');
      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      expect(left()).toBe(1); // stopped: no further runs
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });
});

// --------------------------------------------------------------------------------------------- Twelve Data credits
/** Minimal fake Twelve Data: time_series answers `outputsize` one-hour-spaced bars ending at end_date or now. */
function fakeTwelveData() {
  const calls: URL[] = [];
  const fetch: FetchLike = async (url) => {
    const u = new URL(url);
    calls.push(u);
    const path = u.pathname.replace(/^\//, '');
    if (path !== 'time_series') return { status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ code: 404, message: 'not faked', status: 'error' }) };
    const symbol = u.searchParams.get('symbol')!;
    const interval = u.searchParams.get('interval')!;
    const size = Number(u.searchParams.get('outputsize') ?? '30');
    const step: Record<string, number> = { '1min': 60_000, '5min': 300_000, '15min': 900_000, '1h': 3_600_000, '1day': 86_400_000 };
    const I = step[interval]!;
    const endParam = u.searchParams.get('end_date');
    const endMs = endParam ? Date.parse(`${endParam.replace(' ', 'T')}${endParam.length === 10 ? 'T00:00:00' : ''}Z`) : Date.now();
    const last = Math.floor(endMs / I) * I;
    const values = Array.from({ length: size }, (_, i) => {
      const t = new Date(last - (size - 1 - i) * I).toISOString();
      return { datetime: interval === '1day' ? t.slice(0, 10) : t.slice(0, 19).replace('T', ' '), open: '100.00', high: '101.00', low: '99.00', close: '100.50' };
    });
    const body = { meta: { symbol, interval, exchange: 'FAKE', exchange_timezone: 'UTC', type: 'Digital Currency' }, values, status: 'ok' };
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

describe('GET /api/v1/series spends Twelve Data credits only within per-session and per-address budgets', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the 5th new series a session opens in a minute is refused; loaded series stay readable', async () => {
    const td = fakeTwelveData();
    vi.stubGlobal('fetch', td.fetch);
    vi.stubGlobal('WebSocket', undefined);
    const built = await buildApp(
      loadConfig({
        NODE_ENV: 'test',
        TRACE_DATABASE_PATH: ':memory:',
        TRACE_LOG_LEVEL: 'silent',
        TRACE_FEED_MODE: 'live',
        TWELVE_DATA_API_KEY: 'test-key-0123456789',
        TRACE_LIVE_SYMBOLS: 'BTC/USD,ETH/USD,EUR/USD',
        TRACE_TD_CREDITS_PER_MIN: '1000',
        TRACE_TD_CREDITS_PER_DAY: '0',
      }),
    );
    await built.app.ready();
    try {
      const c = await newClient(built.app);
      const get = (k: string, client = c, remoteAddress = '127.0.0.1') =>
        built.app.inject({ url: `/api/v1/series?seriesKey=${encodeURIComponent(k)}&limit=10`, remoteAddress, headers: { cookie: client.cookie } });
      const keys = ['BTC/USD', 'ETH/USD', 'EUR/USD'].flatMap((s) => ['5min', '15min', '1h', '1day'].map((i) => twelveDataSeriesKey(s, i)));
      const statuses: number[] = [];
      for (const k of keys.slice(0, 5)) statuses.push((await get(k)).statusCode);
      // The default series (BTC/USD 1min) was loaded at start and is not one of these 5.
      expect(statuses).toEqual([200, 200, 200, 200, 429]);
      const refused = await get(keys[5]!);
      expect(refused.json().error.code).toBe('RATE_LIMITED');
      expect(refused.json().error.message).toContain('per session');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      // Series that are already loaded cost nothing and are never counted.
      for (let i = 0; i < 15; i++) expect((await get(keys[0]!)).statusCode).toBe(200);
      expect((await get(twelveDataSeriesKey('BTC/USD', '1min'))).statusCode).toBe(200);
      // A second session at the same address shares the address budget (4 per minute, half the free plan's 8).
      const c2 = await newClient(built.app);
      const sameAddress = await get(keys[5]!, c2);
      expect(sameAddress.statusCode).toBe(429);
      expect(sameAddress.json().error.message).toContain('per address');
      // From another address the second session (which has spent nothing itself) loads.
      expect((await get(keys[5]!, c2, '198.51.100.70')).statusCode).toBe(200);
    } finally {
      await built.app.close();
    }
  }, 30_000);
});
