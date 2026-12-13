// Reasoning / thinking capability memory: a model that rejects the optional parameter is probed once per process,
// not on every turn. The real SDK adapters run against a stubbed fetch, so no request leaves the machine.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paramSupported, resetParamSupportForTests } from '../src/ai/providers/capabilities.ts';
import { geminiAdapter } from '../src/ai/providers/gemini.ts';
import { openAiAdapter } from '../src/ai/providers/openai.ts';
import type { ConversationInit, StepRequest } from '../src/ai/providers/types.ts';

const KEY = 'sk-test-capability-cache-0123456789';

interface Seen {
  url: string;
  body: Record<string, unknown>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubFetch(handler: (seen: Seen) => Response): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body ?? (input instanceof Request ? await input.text() : '');
    const s: Seen = { url, body: raw ? (JSON.parse(String(raw)) as Record<string, unknown>) : {} };
    seen.push(s);
    return handler(s);
  });
  return seen;
}

const init = (model: string): ConversationInit => ({ apiKey: KEY, model, history: [], userMessage: '<question>\nhi\n</question>', timeoutMs: 5_000, maxRetries: 0 });
const step = (): StepRequest => ({ system: 'sys', tools: [], toolChoice: 'auto', signal: new AbortController().signal });

beforeEach(() => resetParamSupportForTests());
afterEach(() => {
  vi.unstubAllGlobals();
  resetParamSupportForTests();
});

describe('OpenAI reasoning effort', () => {
  const OK = {
    id: 'resp_1',
    object: 'response',
    created_at: 0,
    status: 'completed',
    model: 'x',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
  };
  const REJECT = { error: { message: "Unsupported parameter: 'reasoning.effort' is not supported with this model.", type: 'invalid_request_error', param: 'reasoning.effort', code: 'unsupported_parameter' } };

  it('a model that rejects it is probed once; later conversations skip the failed round trip', async () => {
    const seen = stubFetch((s) => (s.body.model === 'plain-model' && s.body.reasoning ? json(400, REJECT) : json(200, OK)));

    const first = await openAiAdapter.startConversation(init('plain-model')).step(step());
    expect(first.text).toBe('ok');
    // Rejected once with reasoning, then resent without it.
    expect(seen.map((s) => 'reasoning' in s.body)).toEqual([true, false]);
    expect(paramSupported('openai', 'plain-model', 'reasoning')).toBe(false);

    await openAiAdapter.startConversation(init('plain-model')).step(step());
    expect(seen.map((s) => 'reasoning' in s.body)).toEqual([true, false, false]);

    // The memory is per model: a model that accepts it still gets it.
    await openAiAdapter.startConversation(init('reasoning-model')).step(step());
    expect(seen.at(-1)!.body).toMatchObject({ model: 'reasoning-model', reasoning: { effort: 'low' } });
    expect(seen).toHaveLength(4);
  });

  it('the connection test uses the same memory', async () => {
    const seen = stubFetch((s) => (s.body.reasoning ? json(400, REJECT) : json(200, { ...OK, output: [{ type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'ping', arguments: '{"ok":true}', status: 'completed' }] })));
    expect((await openAiAdapter.testConnection(KEY, 'plain-model', { timeoutMs: 5_000 })).toolCalled).toBe(true);
    expect((await openAiAdapter.testConnection(KEY, 'plain-model', { timeoutMs: 5_000 })).toolCalled).toBe(true);
    expect(seen.map((s) => 'reasoning' in s.body)).toEqual([true, false, false]);
  });
});

describe('Gemini thinking level', () => {
  const OK = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
  const REJECT = { error: { code: 400, message: 'Thinking level is not supported for this model.', status: 'INVALID_ARGUMENT' } };
  const thinks = (s: Seen) => Boolean((s.body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig);

  it('a model that rejects it is probed once; later conversations skip the failed round trip', async () => {
    const seen = stubFetch((s) => (s.url.includes('gemini-plain') && thinks(s) ? json(400, REJECT) : json(200, OK)));

    const first = await geminiAdapter.startConversation(init('gemini-plain')).step(step());
    expect(first.text).toBe('ok');
    // LOW, then a zero budget, are each rejected once; then it is sent without thinking settings.
    expect(seen.map(thinks)).toEqual([true, true, false]);
    expect(paramSupported('gemini', 'gemini-plain', 'thinking')).toBe(false);

    await geminiAdapter.startConversation(init('gemini-plain')).step(step());
    expect(seen.map(thinks)).toEqual([true, true, false, false]);

    await geminiAdapter.startConversation(init('gemini-thinks')).step(step());
    expect(thinks(seen.at(-1)!)).toBe(true);
    expect(seen).toHaveLength(5);
  });

  it('a voice turn asks for the least thinking first', async () => {
    const seen = stubFetch(() => json(200, OK));
    await geminiAdapter.startConversation({ ...init('gemini-fast'), fast: true }).step(step());
    expect((seen[0]!.body.generationConfig as { thinkingConfig?: unknown }).thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });
  });
});
