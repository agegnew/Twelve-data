// Opt-in network check (TRACE_AI_LIVE=1): each real adapter lists models with an obviously invalid key against the
// provider's real endpoint, and the failure must map to AI_KEY_REJECTED. No real key is ever used or read.
import type { AiProvider } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { failureToApiError } from '../src/ai/providers/errors.ts';
import { providerAdapter, toProviderFailure } from '../src/ai/providers/index.ts';

const FAKE_KEY = 'invalid-key-for-trace-tests-000';
const live = process.env.TRACE_AI_LIVE === '1';

describe.skipIf(!live)('live provider endpoints with an invalid key', () => {
  for (const provider of ['openai', 'gemini', 'anthropic'] as AiProvider[]) {
    it(`${provider}: listModels -> AI_KEY_REJECTED`, async () => {
      let caught: unknown = null;
      try {
        await providerAdapter(provider).listModels(FAKE_KEY, { timeoutMs: 15_000, signal: AbortSignal.timeout(15_000) });
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      const failure = toProviderFailure(caught, { provider, apiKey: FAKE_KEY, timeoutSeconds: 15 });
      const apiError = failureToApiError(failure);
      expect({ kind: failure.kind, status: failure.status, code: apiError.code, message: failure.message }).toMatchObject({ kind: 'key_rejected', code: 'AI_KEY_REJECTED' });
      expect(failure.message).not.toContain(FAKE_KEY);
    }, 20_000);
  }
});
