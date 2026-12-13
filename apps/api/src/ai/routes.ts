// AI settings (bring-your-own key), model listing, connection test and Ask Trace agent turns.
// Every route needs the session cookie; mutations and provider calls also need the CSRF token. All are rate-limited.
import { AI_PROVIDER_LABEL, AiModelsRequest, AiTestRequest, Id, type AiModelsResponse, type AiSettingsResponse, type AiTestResponse } from '@trace/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter } from '../auth.ts';
import { ApiError, parseOr400 } from '../errors.ts';
import type { Services } from '../routes.ts';
import { AgentService } from './agent.ts';
import { chargeAll } from './budget.ts';
import { failureToApiError } from './providers/errors.ts';
import { providerAdapter, toProviderFailure } from './providers/index.ts';

const PROBE_TIMEOUT_MS = 15_000;

export function registerAiRoutes(app: FastifyInstance, s: Services): void {
  const readLimiter = new RateLimiter(300, 60_000);
  const writeLimiter = new RateLimiter(30, 60_000);
  // Listing and testing call the provider with the person's key: keep them scarce.
  const probeLimiter = new RateLimiter(20, 60_000);
  const agent = new AgentService(s);
  app.addHook('onClose', async () => s.aiSettings.stop());

  const read = (req: FastifyRequest) => {
    const ctx = s.sessions.requireRead(req);
    if (!readLimiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Too many requests; slow down.', { retryAfterSeconds: 30 });
    return ctx;
  };
  const write = (req: FastifyRequest, limiter = writeLimiter) => {
    const ctx = s.sessions.requireWrite(req);
    if (!limiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Too many requests; slow down.', { retryAfterSeconds: 30 });
    return ctx;
  };

  app.get('/api/v1/ai/settings', async (req) => {
    const ctx = read(req);
    const body: AiSettingsResponse = { requestId: req.id, settings: s.aiSettings.view(ctx.sessionId) };
    return body;
  });

  app.put('/api/v1/ai/settings', async (req) => {
    const ctx = write(req);
    const body: AiSettingsResponse = { requestId: req.id, settings: await s.aiSettings.update(ctx.sessionId, req.body) };
    return body;
  });

  app.delete('/api/v1/ai/settings', async (req) => {
    const ctx = write(req);
    const body: AiSettingsResponse = { requestId: req.id, settings: s.aiSettings.clear(ctx.sessionId) };
    return body;
  });

  app.post('/api/v1/ai/models', async (req) => {
    const ctx = write(req, probeLimiter);
    const q = parseOr400(AiModelsRequest, req.body);
    const ai = s.aiSettings.resolve(ctx.sessionId, { provider: q.provider, keySource: q.keySource, ...(q.apiKey ? { apiKey: q.apiKey } : {}) });
    // The shared key's list is fetched once per hour for everyone, not once per visitor.
    if (ai.keySource === 'server') {
      const body: AiModelsResponse = { requestId: req.id, provider: q.provider, models: await s.aiSettings.serverModels(q.provider) };
      return body;
    }
    try {
      const models = await providerAdapter(q.provider).listModels(ai.apiKey, { timeoutMs: PROBE_TIMEOUT_MS, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      const body: AiModelsResponse = { requestId: req.id, provider: q.provider, models };
      return body;
    } catch (err) {
      const f = toProviderFailure(err, { provider: q.provider, apiKey: ai.apiKey, timeoutSeconds: PROBE_TIMEOUT_MS / 1000 });
      req.log.warn({ provider: q.provider, kind: f.kind, status: f.status }, 'ai models: provider failure');
      throw failureToApiError(f);
    }
  });

  // Provider-side failures are an answer (200, ok:false); only our own validation errors are 4xx.
  app.post('/api/v1/ai/test', async (req) => {
    const ctx = write(req, probeLimiter);
    const q = parseOr400(AiTestRequest, req.body);
    const ai = s.aiSettings.resolve(ctx.sessionId, { provider: q.provider, keySource: q.keySource, model: q.model, ...(q.apiKey ? { apiKey: q.apiKey } : {}) });
    if (ai.keySource === 'server') {
      // A test on the shared key is a real model call: allowed models only, charged to the caller's per-IP and the
      // key's global hourly budgets.
      await s.aiSettings.assertServerModel(q.provider, q.model);
      const refused = chargeAll(s.aiSettings.serverCharges(q.provider, req.ip));
      if (refused) throw s.aiSettings.sharedKeyRefusal(refused, q.provider);
    }
    const started = Date.now();
    let ok = false;
    let message: string;
    try {
      const r = await providerAdapter(q.provider).testConnection(ai.apiKey, q.model, { timeoutMs: PROBE_TIMEOUT_MS, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (r.toolCalled) {
        ok = true;
        message = 'Connected. Tool calling works.';
      } else if (q.provider === 'anthropic' && r.answeredInText) {
        ok = true;
        message = 'Connected. The model answered in text instead of calling the test tool; Ask Trace may still work.';
      } else if (r.answeredInText) {
        message = 'The model answered but did not call the test tool, so it may not support tool calling. Choose another model.';
      } else {
        message = `${AI_PROVIDER_LABEL[q.provider]} returned an empty answer. Try again or choose another model.`;
      }
    } catch (err) {
      const f = toProviderFailure(err, { provider: q.provider, apiKey: ai.apiKey, timeoutSeconds: PROBE_TIMEOUT_MS / 1000 });
      req.log.warn({ provider: q.provider, kind: f.kind, status: f.status }, 'ai test: provider failure');
      message = f.message;
    }
    const body: AiTestResponse = { requestId: req.id, ok, provider: q.provider, model: q.model, latencyMs: Date.now() - started, message };
    return body;
  });

  app.post('/api/v1/agent/turns', async (req, reply) => {
    const ctx = write(req);
    // The person pressed Stop or closed the tab: the response socket closes before the reply is written. Abort the
    // provider calls instead of spending their key on an answer nobody receives. (The request stream's own 'close'
    // fires as soon as the body is read, so the response is the one to watch.)
    const client = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) client.abort();
    };
    reply.raw.on('close', onClose);
    try {
      return await agent.turn(ctx.sessionId, req.body, req.id, req.log, client.signal, req.ip);
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.get('/api/v1/agent/turns', async (req) => {
    const ctx = read(req);
    const q = parseOr400(z.object({ investigationId: Id }), req.query);
    return agent.list(ctx.sessionId, q.investigationId, req.id);
  });
}
