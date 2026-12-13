import { emptyView, type AgentTurnResponse, type AiProvider, type QueryEvaluationResponse, type Snapshot } from '@trace/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setAgentLimitsForTests } from '../src/ai/agent.ts';
import { setProviderAdapterFactory } from '../src/ai/providers/index.ts';
import type { ConversationInit, ProviderAdapter, StepRequest, StepResult, ToolResult } from '../src/ai/providers/types.ts';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Db } from '../src/db.ts';
import type { MarketRegistry } from '../src/market/registry.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';

const ORIGIN = 'http://localhost:5173';
const KEY = 'sk-test-Trace0123456789abcdefWXYZ';
let app: FastifyInstance;
let market: MarketRegistry;
let db: Db;

interface Client {
  cookie: string;
  csrf: string;
}

async function newClient(): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  expect(res.statusCode).toBe(201);
  return { cookie: String(res.headers['set-cookie']).split(';')[0]!, csrf: res.json().csrfToken };
}

function call(c: Client, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });
}

async function newInvestigation(c: Client) {
  const res = await call(c, 'POST', '/api/v1/investigations', { title: 'AI', view: emptyView(SYNTHETIC_IDENTITY.seriesKey) });
  expect(res.statusCode).toBe(201);
  return res.json().investigation as { id: string; viewRevision: number };
}

async function capture(c: Client, invId: string, viewRevision = 0): Promise<Snapshot> {
  const buf = market.get(SYNTHETIC_IDENTITY.seriesKey)!;
  const bars = buf.current();
  const first = bars[bars.length - 300]!.id;
  const last = bars[bars.length - 1]!.id;
  const res = await call(c, 'POST', `/api/v1/investigations/${invId}/snapshots`, {
    expectedViewRevision: viewRevision,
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

async function configure(c: Client, provider: AiProvider = 'openai') {
  const res = await call(c, 'PUT', '/api/v1/ai/settings', { provider, model: 'fake-model-1', apiKey: KEY });
  expect(res.statusCode).toBe(200);
}

/** A scripted provider: each step returns what the script says; everything the agent sends is recorded. */
class FakeProvider implements ProviderAdapter {
  readonly provider = 'openai' as const;
  readonly steps: StepRequest[] = [];
  readonly results: ToolResult[][] = [];
  readonly inits: ConversationInit[] = [];
  constructor(private readonly script: (n: number, self: FakeProvider) => StepResult | Promise<StepResult>) {}
  async listModels() {
    return [{ id: 'fake-model-1', label: 'Fake', recommended: true }];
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
        return this.script(n++, this);
      },
      addToolResults: (r: ToolResult[]) => {
        this.results.push(r);
      },
    };
  }
}

const say = (text: string): StepResult => ({ text, toolCalls: [], refused: false, truncated: false });
const use = (...calls: Array<[string, unknown]>): StepResult => ({ text: '', toolCalls: calls.map(([name, args], i) => ({ id: `call_${name}_${i}_${Math.random()}`, name, args })), refused: false, truncated: false });
const RULE_ARGS = { kind: 'sma_cross', period: 10, direction: 'up', intervals: null, thresholdPct: null, lookback: null, fromBarId: null, toBarId: null };

function install(fake: FakeProvider) {
  setProviderAdapterFactory(() => fake);
  return fake;
}

async function ask(c: Client, inv: { id: string }, snap: Snapshot, message: string, extra: Record<string, unknown> = {}) {
  return call(c, 'POST', '/api/v1/agent/turns', { investigationId: inv.id, expectedViewRevision: 0, snapshotId: snap.id, message, ...extra });
}

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    TRACE_DATABASE_PATH: ':memory:',
    TRACE_LOG_LEVEL: 'silent',
    TRACE_FEED_MODE: 'fixture',
    TRACE_FIXTURE_TICK_MS: '60000',
    TRACE_SESSION_SECRET: 'test-secret-for-ai-routes-0123456789abcdef',
    GEMINI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    TRACE_AI_DEFAULT_PROVIDER: '',
  });
  const built = await buildApp(config);
  app = built.app;
  market = built.market;
  db = built.db;
  await app.ready();
}, 30_000);
afterAll(async () => {
  setProviderAdapterFactory(null);
  await app.close();
});
afterEach(() => setProviderAdapterFactory(null));

describe('AI settings (bring your own key)', () => {
  it('round trip: stores the key encrypted, returns only a hint, DELETE clears it', async () => {
    const c = await newClient();
    const empty = await call(c, 'GET', '/api/v1/ai/settings');
    expect(empty.statusCode).toBe(200);
    expect(empty.json().settings).toMatchObject({ provider: null, keySource: 'none', keyHint: null, serverProviders: [] });

    const saved = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'gemini', model: 'gemini-4-hydrogen', apiKey: KEY });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings).toMatchObject({ provider: 'gemini', model: 'gemini-4-hydrogen', keySource: 'own', keyHint: '…WXYZ' });
    expect(saved.body).not.toContain(KEY);
    expect((await call(c, 'GET', '/api/v1/ai/settings')).json().settings.keyHint).toBe('…WXYZ');

    const rows = db.prepare('SELECT ciphertext, key_hint FROM ai_keys').all() as Array<{ ciphertext: Buffer; key_hint: string }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.ciphertext.toString('utf8')).not.toContain(KEY);
      expect(r.ciphertext.toString('latin1')).not.toContain('Trace0123');
    }

    // Changing the model without re-sending the key keeps the stored key.
    const kept = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'gemini', model: 'gemini-3.5-flash-lite' });
    expect(kept.json().settings).toMatchObject({ model: 'gemini-3.5-flash-lite', keyHint: '…WXYZ' });

    const cleared = await call(c, 'DELETE', '/api/v1/ai/settings');
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().settings).toMatchObject({ provider: null, keySource: 'none', keyHint: null });
  }, 30_000);

  it('validates input and refuses unusable choices', async () => {
    const c = await newClient();
    const short = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'openai', model: 'gpt-6-luna', apiKey: 'abc' });
    expect(short.statusCode).toBe(400);
    expect(short.json().error.code).toBe('INVALID_REQUEST');
    expect(short.body).not.toContain('abc"');
    const noKey = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'openai', model: 'gpt-6-luna' });
    expect(noKey.statusCode).toBe(400);
    const server = await call(c, 'PUT', '/api/v1/ai/settings', { provider: 'openai', model: 'gpt-6-luna', keySource: 'server' });
    expect(server.statusCode).toBe(422);
    expect(server.json().error.code).toBe('AI_NOT_CONFIGURED');
    const badProvider = await call(c, 'POST', '/api/v1/ai/models', { provider: 'mistral', apiKey: KEY });
    expect(badProvider.statusCode).toBe(400);
    const noCsrf = await app.inject({ method: 'PUT', url: '/api/v1/ai/settings', headers: { cookie: c.cookie, origin: ORIGIN }, payload: { provider: 'openai', model: 'm', apiKey: KEY } });
    expect(noCsrf.statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v1/ai/settings' })).statusCode).toBe(401);
  }, 30_000);

  it('lists models and tests the connection through the adapter; no key means AI_NOT_CONFIGURED', async () => {
    const c = await newClient();
    const none = await call(c, 'POST', '/api/v1/ai/models', { provider: 'openai' });
    expect(none.statusCode).toBe(422);
    expect(none.json().error.code).toBe('AI_NOT_CONFIGURED');
    install(new FakeProvider(() => say('unused')));
    const models = await call(c, 'POST', '/api/v1/ai/models', { provider: 'openai', apiKey: KEY });
    expect(models.statusCode).toBe(200);
    expect(models.json()).toMatchObject({ provider: 'openai', models: [{ id: 'fake-model-1', recommended: true }] });
    const test = await call(c, 'POST', '/api/v1/ai/test', { provider: 'openai', model: 'fake-model-1', apiKey: KEY });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toMatchObject({ ok: true, provider: 'openai', model: 'fake-model-1' });
  }, 30_000);

  it('maps provider failures: models -> AI_KEY_REJECTED, test -> 200 ok:false, never echoing the key', async () => {
    const c = await newClient();
    const rejecting: ProviderAdapter = {
      provider: 'openai',
      listModels: async () => {
        const { AuthenticationError } = await import('openai');
        throw new AuthenticationError(401, { message: `Incorrect API key provided: ${KEY}` }, undefined, new Headers());
      },
      testConnection: async () => {
        const { AuthenticationError } = await import('openai');
        throw new AuthenticationError(401, { message: `Incorrect API key provided: ${KEY}` }, undefined, new Headers());
      },
      startConversation: () => {
        throw new Error('unused');
      },
    };
    setProviderAdapterFactory(() => rejecting);
    const models = await call(c, 'POST', '/api/v1/ai/models', { provider: 'openai', apiKey: KEY });
    expect(models.statusCode).toBe(422);
    expect(models.json().error).toMatchObject({ code: 'AI_KEY_REJECTED', message: 'The provider rejected this key.' });
    const test = await call(c, 'POST', '/api/v1/ai/test', { provider: 'openai', model: 'm-1', apiKey: KEY });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toMatchObject({ ok: false, message: 'The provider rejected this key.' });
    expect(models.body + test.body).not.toContain(KEY);
  }, 30_000);
});

describe('Ask Trace agent turns', () => {
  it('needs a configured provider (AI_NOT_CONFIGURED) and binds the snapshot to the investigation', async () => {
    const c = await newClient();
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    const res = await ask(c, inv, snap, 'Hi');
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('AI_NOT_CONFIGURED');

    await configure(c);
    const other = await newInvestigation(c);
    const foreign = await ask(c, other, snap, 'Hi');
    expect(foreign.statusCode).toBe(404);
    const d = await newClient();
    await configure(d);
    const dInv = await newInvestigation(d);
    expect((await call(d, 'POST', '/api/v1/agent/turns', { investigationId: dInv.id, expectedViewRevision: 0, snapshotId: snap.id, message: 'x' })).statusCode).toBe(404);
  }, 30_000);

  it('runs tools, substitutes facts, flags an unverified number and keeps evidence ids honest', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    let cited = '';
    const fake = install(
      new FakeProvider((n, self) => {
        if (n === 0) return use(['readSnapshot', {}]);
        if (n === 1) return use(['evaluateRule', RULE_ARGS]);
        const rule = self.results[1]![0]!.output as { evidenceIds: string[]; matchCount: number };
        cited = rule.evidenceIds[0] ?? '';
        return say(
          `The last close was {{fact:lastClose}} against SMA20 {{fact:sma}}.\n1. ${rule.matchCount} upward crosses, latest [${cited}] and also [evd_deadbeef0000].\n2. My guess is 123456.789.`,
        );
      }),
    );
    const res = await ask(c, inv, snap, 'How far is price from its 20-SMA?');
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentTurnResponse;
    expect(body.status).toBe('answered');
    expect(body).toMatchObject({ snapshotId: snap.id, viewRevision: 0, provider: 'openai', model: 'fake-model-1', needsOriginalView: false });
    expect(body.toolTrace.map((t) => t.tool)).toEqual(['readSnapshot', 'evaluateRule']);
    expect(body.toolTrace.every((t) => t.status === 'succeeded' && typeof t.summary === 'string')).toBe(true);
    expect(body.toolTrace[1]).toMatchObject({ query: { kind: 'sma_cross', period: 10, direction: 'up' } });
    expect(body.toolTrace[1]!.evaluationId).toMatch(/^evl_/);
    expect(body.toolLatencyMs).toHaveLength(2);

    // The ledger values come from the engine (readSnapshot output) and replace the tokens verbatim.
    const snapshotOut = fake.results[0]![0]!.output as { facts: Array<{ id: string; value: string }> };
    const lastClose = snapshotOut.facts.find((f) => f.id === 'lastClose')!.value;
    const sma = snapshotOut.facts.find((f) => f.id === 'sma')!.value;
    expect(body.answer).toContain(`The last close was ${lastClose} against SMA20 ${sma}.`);
    expect(body.answer).not.toContain('{{fact:');
    expect(body.facts.map((f) => f.id).sort()).toEqual(['lastClose', 'sma']);
    expect(body.numberCheck.unverified).toEqual(['123456.789']);
    expect(body.numberCheck.total).toBe(4);
    expect(body.numberCheck.verified).toBe(3);

    // Only ids a tool returned this turn are reported.
    const rule = fake.results[1]![0]!.output as { evidenceIds: string[]; matchCount: number };
    expect(rule.matchCount).toBeGreaterThan(0);
    expect(body.evidenceIds).toEqual([cited]);
    expect(body.evidenceIds).not.toContain('evd_deadbeef0000');

    // Prompt hygiene: the question is delimited; tools offered on tool steps.
    expect(fake.inits[0]!.userMessage).toBe('<question>\nHow far is price from its 20-SMA?\n</question>');
    expect(fake.inits[0]!.apiKey).toBe(KEY);
    expect(fake.steps[0]!.toolChoice).toBe('auto');
    expect(fake.steps[0]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['readSnapshot', 'readEvidence', 'evaluateRule']));
    expect(fake.steps[0]!.system).toContain('{{fact:<id>}}');
    expect(fake.steps[0]!.system).toMatch(/^- lastClose = \S+ /m);

    // Persisted and listed (newest last); the stored row never contains the key.
    const list = await call(c, 'GET', `/api/v1/agent/turns?investigationId=${inv.id}`);
    expect(list.statusCode).toBe(200);
    expect(list.json().turns.at(-1)).toMatchObject({ turnId: body.turnId, message: 'How far is price from its 20-SMA?', response: { answer: body.answer } });
    const stored = db.prepare('SELECT tool_trace_json FROM agent_turns WHERE id = ?').get(body.turnId) as { tool_trace_json: string };
    expect(stored.tool_trace_json).not.toContain(KEY);
  }, 30_000);

  it('caps tool calls at 3, answers extra calls with a budget error, then forces a text step', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    const fake = install(new FakeProvider((_n, self) => (self.steps.at(-1)!.toolChoice === 'none' ? say('Done.') : use(['readSnapshot', {}], ['readSnapshot', {}]))));
    const body = (await ask(c, inv, snap, 'Loop forever')).json() as AgentTurnResponse;
    expect(body.status).toBe('answered');
    expect(body.toolTrace).toHaveLength(3);
    expect(fake.steps.map((s) => s.toolChoice)).toEqual(['auto', 'auto', 'none']);
    expect(fake.results[1]![1]).toMatchObject({ isError: true, output: 'tool budget exhausted' });
  }, 30_000);

  it('readEvidence rejects evidence from another snapshot or session', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const a = await capture(c, inv.id);
    const b = await capture(c, inv.id);
    const ev = await call(c, 'POST', `/api/v1/snapshots/${a.id}/evaluate`, { kind: 'query', query: { kind: 'sma_cross', period: 10, direction: 'up' }, scope: a.context.searchRange });
    const evidenceId = (ev.json() as QueryEvaluationResponse).evidence[0]!.id;
    install(new FakeProvider((n) => (n === 0 ? use(['readEvidence', { evidenceId }]) : say('Not available.'))));
    const body = (await ask(c, inv, b, 'Explain', { selectedEvidenceId: evidenceId })).json() as AgentTurnResponse;
    expect(body.toolTrace[0]).toMatchObject({ tool: 'readEvidence', status: 'failed', summary: `Evidence ${evidenceId} is not in this snapshot.` });
    expect(body.evidenceIds).toEqual([]);

    // Same id, bound to its own snapshot: readable. From another session: indistinguishable from unknown.
    install(new FakeProvider((n) => (n === 0 ? use(['readEvidence', { evidenceId }]) : say('Here it is.'))));
    const ok = (await ask(c, inv, a, 'Explain')).json() as AgentTurnResponse;
    expect(ok.toolTrace[0]).toMatchObject({ tool: 'readEvidence', status: 'succeeded', evidenceIds: [evidenceId] });
    const d = await newClient();
    await configure(d);
    const dInv = await newInvestigation(d);
    const dSnap = await capture(d, dInv.id);
    install(new FakeProvider((n) => (n === 0 ? use(['readEvidence', { evidenceId }]) : say('No.'))));
    const foreign = (await ask(d, dInv, dSnap, 'Explain')).json() as AgentTurnResponse;
    expect(foreign.toolTrace[0]).toMatchObject({ status: 'failed', summary: `Evidence ${evidenceId} is not in this snapshot.` });
  }, 30_000);

  it('invalid tool arguments become a failed tool result, not an error', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    const fake = install(new FakeProvider((n) => (n === 0 ? use(['evaluateRule', { kind: 'sma_cross', period: 1 }], ['dropTables', {}]) : say('Sorry.'))));
    const body = (await ask(c, inv, snap, 'Run SMA1')).json() as AgentTurnResponse;
    expect(body.status).toBe('answered');
    expect(body.toolTrace).toHaveLength(1);
    expect(body.toolTrace[0]).toMatchObject({ tool: 'evaluateRule', status: 'failed' });
    expect(fake.results[0]!.map((r) => r.isError)).toEqual([true, true]);
  }, 30_000);

  it('a stale expectedViewRevision is a 409 with the current revision', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    expect((await call(c, 'PATCH', `/api/v1/investigations/${inv.id}`, { expectedViewRevision: 0, view: { ...emptyView(SYNTHETIC_IDENTITY.seriesKey), followLatest: false } })).statusCode).toBe(200);
    const res = await ask(c, inv, snap, 'Hi');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'STALE_VIEW_REVISION', currentViewRevision: 1 });
  }, 30_000);

  it('a provider failure mid-turn answers 200 unavailable with the trace so far and no key', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    install(
      new FakeProvider((n) => {
        if (n === 0) return use(['readSnapshot', {}]);
        throw new Error(`socket hang up while sending ${KEY}`);
      }),
    );
    const res = await ask(c, inv, snap, 'Summarise');
    expect(res.statusCode).toBe(200);
    const body = res.json() as AgentTurnResponse;
    expect(body.status).toBe('unavailable');
    expect(body.toolTrace.map((t) => t.tool)).toEqual(['readSnapshot']);
    expect(body.answer.length).toBeGreaterThan(0);
    expect(res.body).not.toContain(KEY);
    expect(body.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });

    install(new FakeProvider(() => ({ text: '', toolCalls: [], refused: true, truncated: false })));
    const refused = (await ask(c, inv, snap, 'Anything')).json() as AgentTurnResponse;
    expect(refused).toMatchObject({ status: 'unavailable', answer: 'The model declined this request.' });
  }, 30_000);

  it('a provider that never answers hits the step deadline and the turn answers unavailable', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    setAgentLimitsForTests({ stepTimeoutMs: 150, turnDeadlineMs: 400 });
    try {
      // Ignores its abort signal on purpose and never settles: only the service's own deadline can end this turn, so
      // the answer below is reached only if the service stops waiting.
      install(new FakeProvider((n) => (n === 0 ? use(['readSnapshot', {}]) : new Promise<StepResult>(() => {}))));
      const body = (await ask(c, inv, snap, 'Slow')).json() as AgentTurnResponse;
      expect(body).toMatchObject({ status: 'unavailable', answer: 'No answer within 1 s.' });
      expect(body.toolTrace.map((t) => t.tool)).toEqual(['readSnapshot']);
    } finally {
      setAgentLimitsForTests(null);
    }
  }, 30_000);

  it('marks unsupported requests and reports needsOriginalView when the view moved during the turn', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    install(new FakeProvider(() => say('[[unsupported]] I can describe this snapshot and run SMA, return and prior-high rules.')));
    const unsupported = (await ask(c, inv, snap, 'Should I buy?')).json() as AgentTurnResponse;
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.answer.startsWith('I can describe')).toBe(true);

    install(
      new FakeProvider(async () => {
        await call(c, 'PATCH', `/api/v1/investigations/${inv.id}`, { expectedViewRevision: 0, view: { ...emptyView(SYNTHETIC_IDENTITY.seriesKey), followLatest: false } });
        return say('Answer about the captured view.');
      }),
    );
    const moved = (await ask(c, inv, snap, 'What happened?')).json() as AgentTurnResponse;
    expect(moved).toMatchObject({ status: 'answered', needsOriginalView: true, viewRevision: 0 });
  }, 30_000);

  it('offers evaluateNextClose when the service supports it and labels the result hypothetical', async () => {
    const c = await newClient();
    await configure(c);
    const inv = await newInvestigation(c);
    const snap = await capture(c, inv.id);
    const fake = install(
      new FakeProvider((n) => (n === 0 ? use(['evaluateNextClose', { anchorBarId: null, period: 20, assumedNextClose: '100' }]) : say('Hypothetically, see the boundary.'))),
    );
    const body = (await ask(c, inv, snap, 'What if it closes at 100?')).json() as AgentTurnResponse;
    expect(fake.steps[0]!.tools.map((t) => t.name)).toContain('evaluateNextClose');
    expect(body.toolTrace[0]).toMatchObject({ tool: 'evaluateNextClose', status: 'succeeded' });
    expect(body.toolTrace[0]!.evaluationId).toMatch(/^evl_/);
    expect(fake.results[0]![0]!.output).toMatchObject({ hypothetical: true, scenario: { assumedNextClose: '100', period: 20 } });
  }, 30_000);
});
