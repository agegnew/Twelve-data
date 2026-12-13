import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { defaultEngineGate, type EngineGate, SessionService, StoredWriteBudget } from './auth.ts';
import type { Config } from './config.ts';
import { migrate, openDatabase, startSessionPurge, StorageGuard, type Db } from './db.ts';
import { ApiError, sendError } from './errors.ts';
import { EvaluationService } from './evaluations.ts';
import { newId } from './ids.ts';
import { InvestigationService } from './investigations.ts';
import { MarketRegistry } from './market/registry.ts';
import { registerRoutes, type Services } from './routes.ts';
import { AiSettingsService } from './ai/settings.ts';
import { registerAiRoutes } from './ai/routes.ts';
import { fishSpeechBuffer, registerVoiceRoutes } from './voice.ts';
import { CallScripts, registerCallScriptRoutes } from './phone/callScript.ts';
import { phoneAnswerer } from './phone/converse.ts';
import { registerPhoneRoutes } from './phone/routes.ts';
import { PhoneService } from './phone/service.ts';
import { registerAgentApi } from './agentApi.ts';
import { registerMcp } from './mcp.ts';
import { registerMarketRoutes } from './market/routes.ts';
import { registerShareRoutes } from './shares.ts';
import { LiveLinks, registerLiveRoutes } from './live.ts';
import { registerVerifyRoutes } from './verify.ts';
import { SnapshotService } from './snapshots.ts';
import { registerStream } from './stream.ts';

export interface BuiltApp {
  app: FastifyInstance;
  db: Db;
  market: MarketRegistry;
  /** The wired services (tests drive them directly). */
  services: Services;
  /** Phone calls (Twilio): alert and reminder calls. */
  phone: PhoneService;
  /** Runs the hourly expired-session purge now; resolves to the number of sessions removed. */
  purgeExpiredSessions: () => Promise<number>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

export interface BuildOptions {
  startFeeds?: boolean;
  /** Replaces the default engine gate (tests pass one with a fake clock, so wall-clock load never refuses work). */
  engineGate?: EngineGate;
  /** Replaces fetch for Fish Audio calls (tests). */
  voiceFetch?: typeof fetch;
  /** Replaces fetch for Twilio calls (tests). */
  phoneFetch?: typeof fetch;
}

export async function buildApp(config: Config, opts: BuildOptions = {}): Promise<BuiltApp> {
  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]', 'req.headers["x-trace-live"]', 'res.headers["set-cookie"]', '*.apiKey', 'apiKey'],
            // Agent Pen tokens travel in the MCP URL (?live=…): keep them out of the request log.
            serializers: {
              req: (req: { method: string; url: string; hostname?: string; ip?: string }) => ({ method: req.method, url: req.url.replace(/([?&]live=)[^&#]*/g, '$1[redacted]'), hostname: req.hostname, remoteAddress: req.ip }),
            },
          },
    trustProxy: config.trustProxy,
    bodyLimit: 64 * 1024,
    genReqId: () => newId('req'),
  });

  const db = openDatabase(config.databasePath);
  migrate(db);

  // The credit record (provider_credit_days) uses the app's own migrated connection, not a second one.
  const market = new MarketRegistry(config, app.log, { db });
  if (opts.startFeeds !== false) await market.start();

  const sessions = new SessionService(db, config);
  const investigations = new InvestigationService(db, market);
  const storage = new StorageGuard(db, config.databasePath, config.maxDatabaseBytes);
  // One per-address budget for every stored write, so one address cannot bring the StorageGuard to its ceiling.
  const writes = new StoredWriteBudget(config.maxDatabaseBytes);
  const engineGate = opts.engineGate ?? defaultEngineGate();
  const snapshots = new SnapshotService(db, market, investigations, { storage, writes });
  const evaluations = new EvaluationService(db, snapshots, { gate: engineGate, storage, writes });
  // Expired sessions and everything they own are deleted hourly, so storage is freed and the guard can recover.
  const purge = startSessionPurge(db, app.log);
  const aiSettings = new AiSettingsService(db, config);
  if (aiSettings.vault.ephemeral) app.log?.warn?.('TRACE_SESSION_SECRET is not set: stored AI keys will not survive a restart');

  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });

  app.addHook('onSend', async (_req, reply, payload) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) reply.header(k, v);
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) return sendError(reply, req, err);
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      // Fastify-level client errors (malformed JSON, oversized body, wrong content type).
      return sendError(reply, req, new ApiError('INVALID_REQUEST', e.statusCode === 413 ? 'Request body too large.' : 'Malformed request.'));
    }
    req.log.error({ err }, 'unhandled error');
    return sendError(reply, req, new ApiError('INTERNAL', 'Something went wrong on our side.', { retryable: true }));
  });

  const services: Services = { config, db, sessions, market, investigations, snapshots, evaluations, aiSettings, engineGate, storage, live: new LiveLinks() };
  registerRoutes(app, services);
  registerAiRoutes(app, services);
  registerVoiceRoutes(app, services, opts.voiceFetch ? { fetch: opts.voiceFetch } : {});
  // Phone alerts watch the live series themselves, so they start with the feeds (tests start them by hand).
  // On a public https origin a call's script is served from a link: Trace's own voice, and the call listens for a
  // question (phone/callScript.ts). Locally (Twilio cannot reach localhost) the script travels inline.
  const answerer = phoneAnswerer(services);
  const scripts = CallScripts.usable(config.publicOrigin)
    ? new CallScripts(config.publicOrigin, config.voice.apiKey ? (text, ms) => fishSpeechBuffer(config.voice, text, ms, opts.voiceFetch ?? fetch) : null, answerer.answer, answerer.canAnswer, Date.now, (msg, data) => app.log.info(data ?? {}, msg))
    : null;
  const phone = new PhoneService(db, market, config.phone, app.log, { ...(opts.phoneFetch ? { fetch: opts.phoneFetch } : {}), ...(scripts ? { scripts } : {}) });
  if (opts.startFeeds !== false) phone.start();
  registerPhoneRoutes(app, services, phone);
  if (scripts) registerCallScriptRoutes(app, scripts);
  registerAgentApi(app, services);
  registerMcp(app, services);
  registerMarketRoutes(app, services);
  registerShareRoutes(app, services);
  registerLiveRoutes(app, services, services.live);
  registerVerifyRoutes(app, services);
  registerStream(app, sessions, market);

  if (config.webDist && existsSync(join(config.webDist, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      wildcard: false,
      index: false,
      // scripts/precompress.mjs writes .br/.gz siblings at build time; send those when the client accepts them.
      preCompressed: true,
      setHeaders: (res, path) => {
        if (/[\\/]assets[\\/]/.test(path)) res.header('Cache-Control', 'public, max-age=31536000, immutable');
        else res.header('Cache-Control', 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/')) {
        reply.header('Cache-Control', 'no-cache');
        // The chart lab (apps/web/lab.html) and the script-tag example (packages/chart/examples) are their own pages;
        // everything else is the Trace app.
        if (/^\/lab\/?(\?|$)/.test(req.url) && existsSync(join(config.webDist!, 'lab.html'))) return reply.sendFile('lab.html');
        if (/^\/embed\/?(\?|$)/.test(req.url) && existsSync(join(config.webDist!, 'embed', 'index.html'))) {
          // The page loads its script by a relative path, so it must be served from /embed/.
          if (!/^\/embed\//.test(req.url)) return reply.redirect('/embed/', 301);
          return reply.sendFile('embed/index.html');
        }
        return reply.sendFile('index.html');
      }
      return sendError(reply, req, new ApiError('NOT_FOUND', 'Route not found.'));
    });
  } else {
    app.setNotFoundHandler((req, reply) => sendError(reply, req, new ApiError('NOT_FOUND', 'Route not found.')));
  }

  app.addHook('onClose', async () => {
    purge.stop();
    phone.stop();
    market.stop();
    db.close();
  });

  return { app, db, market, services, phone, purgeExpiredSessions: () => purge.runNow() };
}
