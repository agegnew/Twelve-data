// Ask Trace guards (review fixes): shared-key model allowlist, global and per-IP hourly budgets and the cached model
// list, purge of keys whose session ended, abort on client disconnect, the evaluation service's rule work budget and
// busy engine as tool errors, unique Bollinger fact ids, and the number firewall inside a real turn. Providers are
// always the scripted fake below; no request leaves the machine.
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { emptyView, type AgentTurnResponse, type Indicator, type Query, type Snapshot } from '@trace/contracts';
import { D } from '@trace/engine';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CANCELLED_ANSWER } from '../src/ai/agent.ts';
import { setProviderAdapterFactory } from '../src/ai/providers/index.ts';
import type { ConversationInit, ProviderAdapter, StepRequest, StepResult, ToolResult } from '../src/ai/providers/types.ts';
import {
  AiSettingsService,
  SERVER_KEY_CALLS_PER_HOUR,
  SERVER_KEY_CALLS_PER_IP_PER_HOUR,
  setServerKeyIpLimitForTests,
  setServerKeyLimitForTests,
} from '../src/ai/settings.ts';
import { buildApp } from '../src/app.ts';
import { EngineGate } from '../src/auth.ts';
import { loadConfig, type Config } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import { ApiError } from '../src/errors.ts';
import { EvaluationService } from '../src/evaluations.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import type { Services } from '../src/routes.ts';

const ORIGIN = 'http://localhost:5173';
const KEY = 'sk-test-Guards0123456789abcdefWXYZ';
const SHARED_KEY = 'AIza-shared-operator-key-0123456789';
const TURNS_PER_HOUR = 2;

let app: FastifyInstance;
let market: MarketRegistry;
let db: Db;
let config: Config;
let services: Services;

interface Client {
  cookie: string;
  csrf: string;
  /** The address the server sees (light-my-request's default is 127.0.0.1). */
  ip?: string;
}

async function newClient(ip?: string): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN }, ...(ip ? { remoteAddress: ip } : {}) });
  expect(res.statusCode).toBe(201);
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken, ...(ip ? { ip } : {}) };
}

function call(c: Client, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    payload: payload as object,
    headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN },
    ...(c.ip ? { remoteAddress: c.ip } : {}),
  });
}

async function newInvestigation(c: Client, indicators?: Indicator[], query?: Query) {
  const view = { ...emptyView(SYNTHETIC_IDENTITY.seriesKey), ...(indicators ? { indicators } : {}), ...(query ? { query } : {}) };
  const res = await call(c, 'POST', '/api/v1/investigations', { title: 'Guards', view });
  expect(res.statusCode).toBe(201);
  return res.json().investigation as { id: string; viewRevision: number };
}

/** Captures the latest `span` bars (all loaded bars when span is 'all') as the snapshot and its search range. */
async function capture(c: Client, invId: string, span: number | 'all' = 300): Promise<Snapshot> {
  const buf = market.get(SYNTHETIC_IDENTITY.seriesKey)!;
  const bars = buf.current();
  const first = bars[span === 'all' ? 0 : bars.length - span]!.id;
  const last = bars[bars.length - 1]!.id;
  const res = await call(c, 'POST', `/api/v1/investigations/${invId}/snapshots`, {
    expectedViewRevision: 0,
    seriesKey: SYNTHETIC_IDENTITY.seriesKey,
    requestedDataRevision: buf.revision,
    allowNewerRevision: true,
    context: { visibleRange: { fromBarId: first, toBarId: last }, selectedRange: null, searchRange: { fromBarId: first, toBarId: last }, warmupRange: null },
    policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
    cutoffAt: null,
  });
  expect(res.statusCode).toBe(201);
  return res.json().snapshot as Snapshot;
}

async function setup(c: Client, indicators?: Indicator[], opts: { query?: Query; span?: number | 'all' } = {}) {
  const inv = await newInvestigation(c, indicators, opts.query);
  return { inv, snap: await capture(c, inv.id, opts.span) };
}

function ask(c: Client, inv: { id: string }, snap: Snapshot, message = 'Hi') {
  return call(c, 'POST', '/api/v1/agent/turns', { investigationId: inv.id, expectedViewRevision: 0, snapshotId: snap.id, message });
}

class FakeProvider implements ProviderAdapter {
  readonly provider = 'gemini' as const;
  readonly steps: StepRequest[] = [];
  readonly results: ToolResult[][] = [];
  readonly inits: ConversationInit[] = [];
  listCalls = 0;
  constructor(
    private readonly script: (n: number, self: FakeProvider, req: StepRequest) => StepResult | Promise<StepResult>,
    private readonly models = [
      { id: 'fake-model-1', label: 'Fake 1', recommended: true },
      { id: 'fake-model-2', label: 'Fake 2', recommended: false },
    ],
  ) {}
  async listModels() {
    this.listCalls += 1;
    return this.models;
  }
  async testConnection() {
    return { toolCalled: true, answeredInText: false };
  }
  startConversation(init: ConversationInit) {
    this.inits.push(init);
    let n = 0;
    return {
      step: async (req: StepRequest) => {
        this.steps.push(req);
        return this.script(n++, this, req);
      },
      addToolResults: (r: ToolResult[]) => {
        this.results.push(r);
      },
    };
  }
}

const say = (text: string): StepResult => ({ text, toolCalls: [], refused: false, truncated: false });
const use = (name: string, args: unknown): StepResult => ({ text: '', toolCalls: [{ id: `call_${name}_${Math.random()}`, name, args }], refused: false, truncated: false });
const install = (fake: FakeProvider) => {
  setProviderAdapterFactory(() => fake);
  return fake;
};

beforeAll(async () => {
  config = loadConfig({
    NODE_ENV: 'test',
    TRACE_DATABASE_PATH: ':memory:',
    TRACE_LOG_LEVEL: 'silent',
    TRACE_FEED_MODE: 'fixture',
    TRACE_FIXTURE_TICK_MS: '60000',
    TRACE_SESSION_SECRET: 'test-secret-for-ai-guards-0123456789abcdef',
    GEMINI_API_KEY: SHARED_KEY,
    GEMINI_MODEL: 'fake-model-1',
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    TWELVE_DATA_API_KEY: '',
    TRACE_AI_DEFAULT_PROVIDER: 'gemini',
    TRACE_AI_TURNS_PER_HOUR: String(TURNS_PER_HOUR),
  });
  const built = await buildApp(config);
  app = built.app;
  market = built.market;
  db = built.db;
  services = built.services;
  await app.ready();
}, 30_000);
afterAll(async () => {
  setProviderAdapterFactory(null);
  await app.close();
});
afterEach(() => {
  setProviderAdapterFactory(null);
  setServerKeyLimitForTests(null);
  setServerKeyIpLimitForTests(null);
  vi.restoreAllMocks();
});

describe('operator-shared key', () => {
  it('runs only the configured model or one from the key’s live list; listing is cached', async () => {
    const fake = install(new FakeProvider(() => say('unused')));
    const c = await newClient();
    expect((await call(c, 'GET', '/api/v1/ai/settings')).json().settings).toMatchObject({ provider: 'gemini', model: 'fake-model-1', keySource: 'server' });

    const priciest = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'gemini', model: 'gemini-ultra-max', keySource: 'server' });
    expect(priciest.statusCode).toBe(422);
    expect(priciest.json().error).toMatchObject({ code: 'UNSUPPORTED_OPERATION', details: [{ field: 'model' }] });

    const listed = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'gemini', model: 'fake-model-2', keySource: 'server' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().settings).toMatchObject({ model: 'fake-model-2', keySource: 'server' });

    const models = await call(c, 'POST', '/api/v1/ai/models', { provider: 'gemini', keySource: 'server' });
    expect(models.statusCode).toBe(200);
    expect(models.json().models.map((m: { id: string }) => m.id)).toEqual(['fake-model-1', 'fake-model-2']);
    await call(c, 'POST', '/api/v1/ai/models', { provider: 'gemini', keySource: 'server' });
    expect(fake.listCalls).toBe(1);

    const test = await call(c, 'POST', '/api/v1/ai/test', { provider: 'gemini', model: 'gemini-ultra-max', keySource: 'server' });
    expect(test.statusCode).toBe(422);
    expect(test.json().error.code).toBe('UNSUPPORTED_OPERATION');
  }, 30_000);

  it('without a live list only the operator’s configured model is allowed; the failure is remembered, not retried per request', async () => {
    let listCalls = 0;
    setProviderAdapterFactory(() => ({
      provider: 'gemini',
      listModels: async () => {
        listCalls += 1;
        throw new Error('network down');
      },
      testConnection: async () => ({ toolCalled: true, answeredInText: false }),
      startConversation: () => {
        throw new Error('unused');
      },
    }));
    const svc = new AiSettingsService(db, config);
    try {
      await expect(svc.assertServerModel('gemini', 'fake-model-1')).resolves.toBeUndefined();
      await expect(svc.assertServerModel('gemini', 'fake-model-2')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      await expect(svc.assertServerModel('gemini', 'fake-model-2')).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      await expect(svc.serverModels('gemini')).rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR' });
      await expect(svc.assertServerModel('openai', 'fake-model-1')).rejects.toMatchObject({ code: 'AI_NOT_CONFIGURED' });
      // The configured model never needs the list; the three other checks share one failed listing.
      expect(listCalls).toBe(1);
    } finally {
      svc.stop();
    }
  }, 30_000);

  it('concurrent checks share one in-flight listing, which is then cached', async () => {
    let listCalls = 0;
    let release!: () => void;
    const listed = new Promise<void>((r) => (release = r));
    setProviderAdapterFactory(() => ({
      provider: 'gemini',
      listModels: async () => {
        listCalls += 1;
        await listed;
        return [{ id: 'fake-model-2', label: 'Fake 2', recommended: false }];
      },
      testConnection: async () => ({ toolCalled: true, answeredInText: false }),
      startConversation: () => {
        throw new Error('unused');
      },
    }));
    const svc = new AiSettingsService(db, config);
    try {
      const checks = [svc.assertServerModel('gemini', 'fake-model-2'), svc.assertServerModel('gemini', 'fake-model-2'), svc.serverModels('gemini')];
      release();
      const [a, b, models] = await Promise.all(checks);
      expect(a).toBeUndefined();
      expect(b).toBeUndefined();
      expect(models).toEqual([{ id: 'fake-model-2', label: 'Fake 2', recommended: false }]);
      await expect(svc.assertServerModel('gemini', 'fake-model-2')).resolves.toBeUndefined();
      expect(listCalls).toBe(1);
    } finally {
      svc.stop();
    }
  }, 30_000);

  it('one network has its own hourly budget across all of its sessions; a refusal charges nothing', async () => {
    install(new FakeProvider(() => say('Fine.')));
    const ip = '203.0.113.7';
    const a = await newClient(ip);
    const b = await newClient(ip);
    const sa = await setup(a);
    const sb = await setup(b);
    setServerKeyIpLimitForTests(2);

    expect((await ask(a, sa.inv, sa.snap)).statusCode).toBe(200);
    expect((await ask(b, sb.inv, sb.snap)).statusCode).toBe(200);
    const globalBefore = services.aiSettings.serverBudget.used('server:gemini');
    const refused = await ask(b, sb.inv, sb.snap);
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.message).toBe('Your network reached its limit of 2 calls per hour on the shared AI keys. Try later, or add your own key in Settings.');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(30);
    // Nothing was charged: not the global key budget, and not session b's own questions (it has used one of two).
    expect(services.aiSettings.serverBudget.used('server:gemini')).toBe(globalBefore);
    setServerKeyIpLimitForTests(3);
    expect((await ask(b, sb.inv, sb.snap)).statusCode).toBe(200);
    const own = await ask(b, sb.inv, sb.snap);
    expect(own.statusCode).toBe(429);
    expect(own.json().error.message).toBe(`This session reached its limit of ${TURNS_PER_HOUR} questions per hour.`);

    // This network is now at its limit (3 of 3). Another network is unaffected, and so is a session of this network
    // on its own key: only calls on the shared keys are charged to a network.
    const other = await newClient('198.51.100.9');
    const so = await setup(other);
    expect((await ask(other, so.inv, so.snap)).statusCode).toBe(200);
    expect((await ask(a, sa.inv, sa.snap)).statusCode).toBe(429);
    const byok = await newClient(ip);
    expect((await call(byok, 'PUT', '/api/v1/ai/settings', { provider: 'openai', model: 'fake-model-1', apiKey: KEY })).statusCode).toBe(200);
    const sk = await setup(byok);
    expect((await ask(byok, sk.inv, sk.snap)).statusCode).toBe(200);
  }, 30_000);

  it('the shared-key hourly caps come from the config when it sets them, else the built-in defaults', () => {
    type Caps = { serverCallsPerHour?: unknown; serverCallsPerIpPerHour?: unknown };
    // The config without either field (whether or not this build's Config declares them).
    const { serverCallsPerHour: _g, serverCallsPerIpPerHour: _i, ...base } = config.ai as Config['ai'] & Caps;
    const limits = (caps: Caps) => {
      const svc = new AiSettingsService(db, { ...config, ai: { ...base, ...caps } as Config['ai'] });
      try {
        return svc.serverCharges('gemini', '192.0.2.10').map((c) => c.limit);
      } finally {
        svc.stop();
      }
    };
    // Per IP first, then the key's global cap.
    expect(limits({})).toEqual([SERVER_KEY_CALLS_PER_IP_PER_HOUR, SERVER_KEY_CALLS_PER_HOUR]);
    expect(limits({ serverCallsPerHour: 900, serverCallsPerIpPerHour: 250 })).toEqual([250, 900]);
    // 0 is a real setting (no shared-key calls); a value that is not a nonnegative number falls back to the default.
    expect(limits({ serverCallsPerHour: 0, serverCallsPerIpPerHour: -1 })).toEqual([SERVER_KEY_CALLS_PER_IP_PER_HOUR, 0]);
    expect(limits({ serverCallsPerIpPerHour: '250' })).toEqual([SERVER_KEY_CALLS_PER_IP_PER_HOUR, SERVER_KEY_CALLS_PER_HOUR]);
    // The test seam still wins over the config.
    setServerKeyIpLimitForTests(2);
    expect(limits({ serverCallsPerIpPerHour: 250 })).toEqual([2, SERVER_KEY_CALLS_PER_HOUR]);
  });

  it('a connection test on the shared key is charged to the caller’s network too', async () => {
    install(new FakeProvider(() => say('unused')));
    const c = await newClient('203.0.113.8');
    setServerKeyIpLimitForTests(1);
    const first = await call(c, 'POST', '/api/v1/ai/test', { provider: 'gemini', model: 'fake-model-1', keySource: 'server' });
    expect(first.statusCode).toBe(200);
    expect(first.json().ok).toBe(true);
    const second = await call(c, 'POST', '/api/v1/ai/test', { provider: 'gemini', model: 'fake-model-1', keySource: 'server' });
    expect(second.statusCode).toBe(429);
    expect(second.json().error.message).toBe('Your network reached its limit of 1 calls per hour on the shared AI keys. Try later, or add your own key in Settings.');
  }, 30_000);

  it('one hourly budget is shared by all sessions on the shared key; a refusal charges nothing', async () => {
    install(new FakeProvider(() => say('Fine.')));
    const a = await newClient();
    const b = await newClient();
    const sa = await setup(a);
    const sb = await setup(b);
    // Room for exactly two more shared-key calls, whatever earlier tests in this file used.
    const used = services.aiSettings.serverBudget.used('server:gemini');
    setServerKeyLimitForTests(used + 2);

    expect((await ask(a, sa.inv, sa.snap)).statusCode).toBe(200);
    expect((await ask(b, sb.inv, sb.snap)).statusCode).toBe(200);
    const shared = await ask(a, sa.inv, sa.snap);
    expect(shared.statusCode).toBe(429);
    expect(shared.json().error.message).toBe('The shared gemini key reached its hourly limit for all visitors. Try later, or add your own key in Settings.');

    // The refused turn did not use one of session a's two questions: with room on the shared key it may ask once more.
    setServerKeyLimitForTests(used + 10);
    expect((await ask(a, sa.inv, sa.snap)).statusCode).toBe(200);
    const own = await ask(a, sa.inv, sa.snap);
    expect(own.statusCode).toBe(429);
    expect(own.json().error.message).toBe(`This session reached its limit of ${TURNS_PER_HOUR} questions per hour.`);

    // A session on its own key never draws on the shared budget.
    setServerKeyLimitForTests(0);
    const c = await newClient();
    expect((await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'openai', model: 'fake-model-1', apiKey: KEY })).statusCode).toBe(200);
    const sc = await setup(c);
    expect((await ask(c, sc.inv, sc.snap)).statusCode).toBe(200);
  }, 30_000);
});

describe('stored keys of ended sessions', () => {
  const sessionOf = () => {
    const row = db.prepare("SELECT owner_session_id AS id FROM ai_keys WHERE provider = 'anthropic' ORDER BY created_at DESC, rowid DESC LIMIT 1").get() as { id: string };
    return row.id;
  };
  const keyCount = (owner: string) => (db.prepare('SELECT COUNT(*) AS n FROM ai_keys WHERE owner_session_id = ?').get(owner) as { n: number }).n;
  async function withKey(): Promise<{ c: Client; owner: string }> {
    const c = await newClient();
    expect((await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'anthropic', model: 'fake-model-1', apiKey: KEY })).statusCode).toBe(200);
    return { c, owner: sessionOf() };
  }

  it('are deleted at startup and hourly once the session expired or was revoked; live sessions keep theirs', async () => {
    const live = await withKey();
    const expired = await withKey();
    const revoked = await withKey();
    db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(expired.owner);
    db.prepare("UPDATE sessions SET revoked_at = '2026-12-12T00:00:00.000Z' WHERE id = ?").run(revoked.owner);
    // The owner of the expired session can no longer reach DELETE /ai/settings, so the server must forget the key.
    expect((await call(expired.c, 'DELETE', '/api/v1/ai/settings')).statusCode).toBe(401);
    expect(keyCount(expired.owner)).toBe(1);

    const svc = new AiSettingsService(db, config); // startup purge
    try {
      expect(keyCount(expired.owner)).toBe(0);
      expect(keyCount(revoked.owner)).toBe(0);
      expect(keyCount(live.owner)).toBe(1);
      expect(svc.purgeExpiredKeys()).toBe(0);

      // Reading a key whose session has since expired deletes it as well.
      const later = await withKey();
      db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(later.owner);
      expect(svc.view(later.owner).keyHint).toBeNull();
      expect(keyCount(later.owner)).toBe(0);
    } finally {
      svc.stop();
    }
    // The person can still delete their own key while the session lives.
    expect((await call(live.c, 'DELETE', '/api/v1/ai/settings')).statusCode).toBe(200);
    expect(keyCount(live.owner)).toBe(0);
  }, 30_000);
});

describe('client disconnect', () => {
  it('aborts the provider call, runs no further step and records the turn as cancelled', async () => {
    // Port 0: the OS picks a free port, so a dev server or a parallel test run can never collide with this one.
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    let sawAbort = false;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const fake = install(
      new FakeProvider((n, _self, req) => {
        if (n === 0) return use('readSnapshot', {});
        markStarted();
        return new Promise<StepResult>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            sawAbort = true;
            reject(new Error('aborted'));
          });
        });
      }),
    );
    const c = await newClient();
    const { inv, snap } = await setup(c);
    const body = JSON.stringify({ investigationId: inv.id, expectedViewRevision: 0, snapshotId: snap.id, message: 'Stop me' });
    const clientReq = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/v1/agent/turns',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN },
    });
    clientReq.on('error', () => {});
    clientReq.end(body);
    await started;
    clientReq.destroy();

    // The pending step never settles on its own (only an abort rejects it), and the step deadline is 20 s, so a row
    // recorded with the cancellation answer before then can only come from the client's disconnect.
    const row = await vi.waitFor(
      () => {
        const r = db.prepare('SELECT status, answer, tool_trace_json FROM agent_turns WHERE investigation_id = ?').get(inv.id) as
          | { status: string; answer: string; tool_trace_json: string }
          | undefined;
        if (!r) throw new Error('turn not recorded yet');
        return r;
      },
      { timeout: 15_000, interval: 30 },
    );
    expect(sawAbort).toBe(true);
    expect(fake.steps).toHaveLength(2);
    expect(row.status).toBe('unavailable');
    expect(row.answer).toBe(CANCELLED_ANSWER);
    const stored = JSON.parse(row.tool_trace_json) as AgentTurnResponse;
    expect(stored.toolTrace.map((t) => t.tool)).toEqual(['readSnapshot']);
    expect(stored.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });
  }, 30_000);
});

describe('evaluateRule compute bound', () => {
  const rule = (period: number) => ({ kind: 'sma_cross', period, direction: 'up', intervals: null, thresholdPct: null, lookback: null, fromBarId: null, toBarId: null });

  it('the agent runs every rule the service accepts and passes the service’s own 422 for an over-budget rule to the model', async () => {
    const c = await newClient();
    // The search range covers every loaded bar, as the web's snapshots do.
    const { inv, snap } = await setup(c, undefined, { span: 'all' });
    expect(snap.barCount).toBeGreaterThanOrEqual(2000);
    const owner = (db.prepare('SELECT owner_session_id AS id FROM snapshots WHERE id = ?').get(snap.id) as { id: string }).id;

    // The real service's budget fits every request within the hard caps, so the over-budget refusal comes from a real
    // EvaluationService with a small budget, used for the SMA 21 rule only.
    const small = new EvaluationService(db, services.snapshots, { ruleWorkBudget: 1000 });
    const real = services.evaluations.evaluate.bind(services.evaluations);
    const addresses: Array<string | undefined> = [];
    vi.spyOn(services.evaluations, 'evaluate').mockImplementation(((o: string, id: string, body: unknown, requestId: string, address?: string) => {
      addresses.push(address);
      return (body as { query?: { period?: number } }).query?.period === 21 ? small.evaluate(o, id, body, requestId, address) : real(o, id, body, requestId, address);
    }) as never);
    const body = { kind: 'query', query: { kind: 'sma_cross', period: 21, direction: 'up' }, scope: snap.context.searchRange, barPolicy: snap.policy.barPolicy, gapPolicy: snap.policy.gapPolicy, limit: 200 };
    let refusal = '';
    try {
      small.evaluate(owner, snap.id, body, 'req_direct');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const e = err as ApiError;
      expect(e.status).toBe(422);
      const details = (e.extra.details ?? []).slice(0, 3).map((d) => `${d.field}: ${d.reason}`);
      refusal = details.length ? `${e.message} (${details.join('; ')})` : e.message;
    }
    expect(refusal).not.toBe('');

    const fake = install(
      new FakeProvider((step) => {
        if (step === 0) return use('evaluateRule', rule(21));
        if (step === 1) return use('evaluateRule', rule(200));
        return say('Done.');
      }),
    );
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    // The model receives the service's message and details (the scope that fits), word for word.
    expect(res.toolTrace[0]).toMatchObject({ tool: 'evaluateRule', status: 'failed', summary: refusal });
    expect(fake.results[0]![0]).toMatchObject({ isError: true, output: refusal });
    // SMA 200 over all 2,000+ bars runs: the earlier tool-level pre-check (bars × window ≤ 250,000) refused it although
    // the chart's Run accepts it.
    expect(res.toolTrace[1]).toMatchObject({ tool: 'evaluateRule', status: 'succeeded' });
    expect(res.status).toBe('answered');
    // The agent's evaluations are charged to the person's network address, as the chart's own Run is.
    expect(addresses.slice(-2)).toEqual(['127.0.0.1', '127.0.0.1']);
  }, 30_000);

  it('a busy engine’s 429 reaches the model with its retry time', async () => {
    const c = await newClient();
    const { inv, snap } = await setup(c);
    // A real EngineGate on a stopped clock, already over its budget: admit() throws exactly what a busy server throws.
    const busy = new EngineGate(1, 1000, () => 0);
    busy.charge(5);
    vi.spyOn(services.engineGate, 'admit').mockImplementation(() => busy.admit());
    const fake = install(new FakeProvider((step) => (step === 0 ? use('evaluateRule', rule(13)) : say('The engine was busy.'))));
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    // (5 − 1) / (1 / 1000) + 1 = 4001 ms, rounded up to whole seconds.
    const busyMessage = 'The engine is busy with other requests; retry in 5 s.';
    expect(res.toolTrace[0]).toMatchObject({ tool: 'evaluateRule', status: 'failed', summary: busyMessage });
    expect(fake.results[0]![0]).toMatchObject({ isError: true, output: busyMessage });
    expect(res.status).toBe('answered');
  }, 30_000);
});

describe('fact ids and the number firewall in a real turn', () => {
  it('two Bollinger bands with one period get distinct ids; the extra k=2 band is not duplicated', async () => {
    const c = await newClient();
    const indicators: Indicator[] = [
      { kind: 'sma', period: 20 },
      { kind: 'bbands', period: 20, k: '2.5' },
      { kind: 'ema', period: 50 },
      { kind: 'bbands', period: 20, k: '2.0' },
    ];
    const { inv, snap } = await setup(c, indicators);
    const fake = install(
      new FakeProvider((n) => (n === 0 ? use('readSnapshot', {}) : say('Upper {{fact:bb20k2.5.upper}} and {{fact:bb20.upper}}, middle {{fact:bb20.mid}}.'))),
    );
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    expect(res.status).toBe('answered');
    const facts = (fake.results[0]![0]!.output as { facts: Array<{ id: string; value: string }> }).facts;
    const ids = facts.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('bb20'))).toEqual(['bb20k2.5.upper', 'bb20k2.5.mid', 'bb20k2.5.lower', 'bb20.upper', 'bb20.mid', 'bb20.lower']);
    expect(fake.steps[0]!.system.match(/^- bb20\.upper = /gm)).toHaveLength(1);

    const v = (id: string) => facts.find((f) => f.id === id)!.value;
    expect(res.answer).toBe(`Upper ${v('bb20k2.5.upper')} and ${v('bb20.upper')}, middle ${v('bb20.mid')}.`);
    expect(res.numberCheck).toEqual({ verified: 3, total: 3, unverified: [] });
    // Upper = mid + k·σ for each band, so (U(2.5) − M) / (U(2) − M) = 2.5 / 2 = 1.25.
    const mid = new D(v('bb20.mid'));
    expect(v('bb20k2.5.mid')).toBe(v('bb20.mid'));
    const ratio = new D(v('bb20k2.5.upper')).minus(mid).div(new D(v('bb20.upper')).minus(mid));
    expect(ratio.minus('1.25').abs().lt('1e-30')).toBe(true);
  }, 30_000);

  it('label digits and bare periods do not verify claims; named parameters do', async () => {
    const c = await newClient();
    const { inv, snap } = await setup(c);
    install(new FakeProvider(() => say('RSI is 50, neutral, and the close is 2% above; the Bollinger(20, 2) upper band is {{fact:bb20.upper}} and the EMA 50 is {{fact:ema50}}.')));
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    expect(res.status).toBe('answered');
    // Checked: 50, 2%, 20 (bb period), 2 (bb k), 50 (EMA period) and two tokens.
    expect(res.numberCheck).toEqual({ verified: 5, total: 7, unverified: ['50', '2%'] });
  }, 30_000);

  it('after readSnapshot, structural periods and prose distances verify only in context and with the right sign', async () => {
    // An SMA period no price, count or percentage of this chart can equal: prices are near 100.00, and SMA437 over
    // about 2,000 bars has far fewer crosses. The warm-up count ("437 bars could not be evaluated") is a length.
    const c = await newClient();
    const { inv, snap } = await setup(c, undefined, { query: { kind: 'sma_cross', period: 437, direction: 'up' }, span: 'all' });
    let expected: { verified: number; total: number; unverified: string[] } | null = null;
    const fake = install(
      new FakeProvider((n, self) => {
        if (n === 0) return use('readSnapshot', {});
        const out = self.results[0]![0]!.output as { chart: { smaPeriod: number }; facts: Array<{ id: string; value: string }>; summary: string };
        expect(out.chart.smaPeriod).toBe(437);
        const boundary = out.facts.find((f) => f.id === 'nextCloseBoundary')!.value;
        // The engine states the distance as a magnitude after the direction word, display-rounded.
        const m = /Last close is (above|below) SMA437 \S+ by ([0-9.]+) \(/.exec(out.summary);
        expect(m).not.toBeNull();
        const [, dir, shown] = m!;
        const flipped = `${dir === 'below' ? '+' : '-'}${shown}`;
        expected = { verified: 4, total: 6, unverified: ['437%', flipped] };
        return say(
          `The SMA 437 is {{fact:sma}}; that is not a fall of 437% from the high. The close is ${shown} ${dir} the SMA (not ${flipped}). ` +
            `The next close sits above the SMA only if it is greater than ${boundary}.`,
        );
      }),
    );
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    expect(res.status).toBe('answered');
    expect(fake.steps).toHaveLength(2);
    // Verified: "SMA 437" (the chart SMA's period, named as one), the sma token, the distance by magnitude, and the
    // engine's full next-close boundary. Unverified: 437 as a percentage, and the distance with its sign flipped.
    expect(res.numberCheck).toEqual(expected);
  }, 30_000);

  it('a downward return rule’s threshold verifies only with the sign the rule gives it', async () => {
    const c = await newClient();
    const { inv, snap } = await setup(c);
    // An unusual threshold, so no price, fact or count of this chart can equal it by chance.
    const args = { kind: 'return', intervals: 5, direction: 'down', thresholdPct: '0.3719', period: null, lookback: null, fromBarId: null, toBarId: null };
    install(new FakeProvider((n) => (n === 0 ? use('evaluateRule', args) : say('Returns below -0.3719% were searched; a rise above +0.3719% was not the rule.'))));
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    expect(res.status).toBe('answered');
    expect(res.toolTrace.map((t) => t.status)).toEqual(['succeeded']);
    // The tool result carries thresholdPct "0.3719" (a magnitude) and the rule text "below -0.3719%".
    expect(res.numberCheck).toEqual({ verified: 1, total: 2, unverified: ['+0.3719%'] });
  }, 30_000);

  it('a long answer without spaces is shortened to the length shown, not discarded', async () => {
    const c = await newClient();
    const { inv, snap } = await setup(c);
    install(new FakeProvider(() => say('数'.repeat(4500))));
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    expect(res.status).toBe('answered');
    expect(res.answer).toBe(`${'数'.repeat(3999)}…`);
    expect(res.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });
  }, 30_000);

  it('an invented id stays visible and flagged; the chart-period alias resolves', async () => {
    const c = await newClient();
    const { inv, snap } = await setup(c);
    const fake = install(new FakeProvider((n) => (n === 0 ? use('readSnapshot', {}) : say('SMA {{fact:sma20}}, RSI {{fact:rsi14}}, odd {{fact:macd}}.'))));
    const res = (await ask(c, inv, snap)).json() as AgentTurnResponse;
    const facts = (fake.results[0]![0]!.output as { facts: Array<{ id: string; value: string }> }).facts;
    const v = (id: string) => facts.find((f) => f.id === id)!.value;
    expect(res.answer).toBe(`SMA ${v('sma')}, RSI ${v('rsi')}, odd {{fact:macd}}.`);
    expect(res.numberCheck).toEqual({ verified: 2, total: 3, unverified: ['{{fact:macd}}'] });
  }, 30_000);
});
