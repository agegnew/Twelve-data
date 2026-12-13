import type { LiveLinks } from './live.ts';
import {
  Id,
  InvestigationCreateRequest,
  InvestigationUpdateRequest,
  SnapshotCaptureRequest,
  type InstrumentsResponse,
  type InvestigationResponse,
  type SeriesResponse,
  type SessionResponse,
  type SnapshotCaptureResponse,
  type SnapshotResponse,
} from '@trace/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter, ReadLimits, SESSION_COOKIE, takeAll, type EngineGate, type SessionService } from './auth.ts';
import type { Config } from './config.ts';
import type { Db, StorageGuard } from './db.ts';
import { ApiError, notFound, parseOr400 } from './errors.ts';
import { OutcomesQuery, type EvaluationService } from './evaluations.ts';
import type { InvestigationService } from './investigations.ts';
import type { MarketRegistry } from './market/registry.ts';
import type { SnapshotService } from './snapshots.ts';
import type { AiSettingsService } from './ai/settings.ts';

export interface Services {
  config: Config;
  db: Db;
  sessions: SessionService;
  market: MarketRegistry;
  investigations: InvestigationService;
  snapshots: SnapshotService;
  evaluations: EvaluationService;
  aiSettings: AiSettingsService;
  /** Shared bound on synchronous engine time for describe and evaluation work (auth.ts EngineGate). */
  engineGate: EngineGate;
  /** Database size ceiling for new snapshots and evaluations (db.ts StorageGuard). */
  storage: StorageGuard;
  /** Agent Pen live links (live.ts), in memory. */
  live: LiveLinks;
}

/**
 * Twelve Data credits spent on a person's behalf (opening a curated series that is not loaded, or paging older
 * history) are budgeted per session and per address, so one visitor cannot drain the server's shared key. Reads of
 * series that are already loaded cost nothing and are not counted. The free plan has 8 credits a minute and 800 a
 * day: one address may use at most half a minute's credits (the rest stays for live polls) and an eighth of a day's.
 */
export const SERIES_CREDIT_LIMITS = {
  perSessionPerMinute: 4,
  perSessionPerDay: 60,
  perAddressPerMinute: 4,
  perAddressPerDay: 100,
} as const;

/** Per-session and per-address budget for Twelve Data credits spent on someone's behalf. */
export class SeriesCreditBudget {
  private readonly sessionMinute = new RateLimiter(SERIES_CREDIT_LIMITS.perSessionPerMinute, 60_000);
  private readonly addressMinute = new RateLimiter(SERIES_CREDIT_LIMITS.perAddressPerMinute, 60_000);
  private readonly sessionDay = new RateLimiter(SERIES_CREDIT_LIMITS.perSessionPerDay, 86_400_000);
  private readonly addressDay = new RateLimiter(SERIES_CREDIT_LIMITS.perAddressPerDay, 86_400_000);

  /** Counts one credit-spending action (a series load or an older-history page), or throws 429 without counting. */
  take(sessionId: string, address: string): void {
    const pairs = [
      [this.sessionMinute, sessionId, 'per minute per session'],
      [this.addressMinute, address, 'per minute per address'],
      [this.sessionDay, sessionId, 'per day per session'],
      [this.addressDay, address, 'per day per address'],
    ] as const;
    const refused = takeAll(pairs.map(([limiter, key]) => [limiter, key] as const));
    if (refused < 0) return;
    const [limiter, key, scope] = pairs[refused]!;
    throw new ApiError(
      'RATE_LIMITED',
      `Loading new series or older history uses this server's shared Twelve Data credits: at most ${limiter.limit} loads ${scope}. Series already loaded still work.`,
      { retryAfterSeconds: limiter.retryAfterSeconds(key) },
    );
  }
}

const seriesCreditBudgets = new WeakMap<MarketRegistry, SeriesCreditBudget>();

/**
 * The one budget of a market registry, shared by every path that opens series or pages history for a person
 * (GET /api/v1/series here; the stream's subscribe can use the same one), so the paths cannot be combined to
 * spend twice the allowance.
 */
export function seriesCreditBudget(market: MarketRegistry): SeriesCreditBudget {
  let b = seriesCreditBudgets.get(market);
  if (!b) {
    b = new SeriesCreditBudget();
    seriesCreditBudgets.set(market, b);
  }
  return b;
}

const SeriesQuery = z.object({
  seriesKey: Id,
  beforeBarId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
  cursor: z.string().min(1).max(256).optional(),
});
const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
  cursor: z.string().min(1).max(256).optional(),
});
const EvalPageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: z.string().min(1).max(256).optional(),
});
const IdParam = (name: string) => z.object({ [name]: Id });

export function registerRoutes(app: FastifyInstance, s: Services): void {
  const sessionLimiter = new RateLimiter(30, 10 * 60_000);
  const writeLimiter = new RateLimiter(120, 60_000);
  // Owner sessions: 600/min. Share links: 600/min per link and 120/min per (link, address), never the owner's budget.
  const readLimits = new ReadLimits(600, 600, 120);
  const credits = seriesCreditBudget(s.market);
  const takeSeriesCredit = (sessionId: string, ip: string) => credits.take(sessionId, ip);

  const write = (req: FastifyRequest) => {
    const ctx = s.sessions.requireWrite(req);
    if (!writeLimiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Too many changes; slow down.', { retryAfterSeconds: 30 });
    return ctx;
  };
  const read = (req: FastifyRequest) => {
    const ctx = s.sessions.requireRead(req);
    if (!readLimits.take(ctx, req.ip)) throw new ApiError('RATE_LIMITED', 'Too many requests; slow down.', { retryAfterSeconds: 30 });
    return ctx;
  };

  app.get('/healthz', async () => ({ status: 'ok', version: s.config.version }));
  app.get('/readyz', async (_req, reply) => {
    let dbOk = false;
    try {
      dbOk = s.db.prepare('SELECT 1 AS ok').get() !== undefined;
    } catch {
      dbOk = false;
    }
    const ready = dbOk && s.market.ready();
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ok' : 'not_ready', version: s.config.version });
  });

  // Session bootstrap: origin-checked, rate-limited, sets the HttpOnly cookie, returns the CSRF token.
  app.post('/api/v1/session', async (req, reply) => {
    if (!s.sessions.originAllowed(req)) throw new ApiError('OPERATION_FORBIDDEN', 'Request origin is not allowed.');
    if (!sessionLimiter.take(req.ip)) throw new ApiError('RATE_LIMITED', 'Too many sessions from this address.', { retryAfterSeconds: 600 });
    const created = s.sessions.create();
    reply.setCookie(SESSION_COOKIE, created.token, {
      httpOnly: true,
      secure: s.config.secureCookies,
      sameSite: 'lax',
      path: '/',
      expires: new Date(created.expiresAt),
    });
    const body: SessionResponse = { requestId: req.id, csrfToken: created.csrfToken, expiresAt: created.expiresAt };
    return reply.code(201).send(body);
  });

  app.get('/api/v1/instruments', async (req) => {
    read(req);
    const q = parseOr400(z.object({ q: z.string().min(1).max(100).optional() }), req.query);
    // Items carry extension fields (kind, availability, reason, streamed, defaultSeriesKey, sourceLabel): market/registry.ts InstrumentItem.
    const body: InstrumentsResponse & { defaultSeriesKey: string | null } = { requestId: req.id, items: s.market.instruments(q.q), nextCursor: null, defaultSeriesKey: s.market.defaultSeriesKey() };
    return body;
  });

  // Bounded normalized history, newest first page by default; beforeBarId pages backwards. Curated series are created
  // on first request (no other series ever is); paging past the oldest retained bar loads older provider history.
  app.get('/api/v1/series', async (req) => {
    const ctx = read(req);
    const q = parseOr400(SeriesQuery, req.query);
    // Charged only when opening the series starts a first history load from Twelve Data (one credit): not when it is
    // loaded or already loading, nor while the provider refuses the symbol, but again once that refusal's retry is due
    // (MarketRegistry.needsFirstLoad, the same test the stream's subscribe uses).
    if (s.market.needsFirstLoad(q.seriesKey)) takeSeriesCredit(ctx.sessionId, req.ip);
    const buffer = await s.market.ensure(q.seriesKey);
    if (!buffer) throw notFound('Series');
    if (buffer.size() === 0) {
      const a = s.market.availabilityOf(q.seriesKey);
      if (a.state === 'unavailable') throw new ApiError('UPSTREAM_UNAVAILABLE', `Not available with this Twelve Data key: ${a.reason ?? 'refused'}`, { retryable: false });
      throw new ApiError('UPSTREAM_UNAVAILABLE', buffer.status.detail ?? 'History is not loaded yet.', { retryable: true, retryAfterSeconds: 30 });
    }
    const coverageReasons: string[] = [];
    if (q.beforeBarId) {
      const at = buffer.indexOf(q.beforeBarId);
      if (at !== undefined && at - q.limit < 0 && s.market.canExtendHistory(q.seriesKey)) {
        takeSeriesCredit(ctx.sessionId, req.ip); // older provider history: one credit per page
        if ((await s.market.extendHistory(q.seriesKey)) === 'unavailable') coverageReasons.push('OLDER_HISTORY_UNAVAILABLE');
      }
    }
    const rev = buffer.revision;
    const bars = buffer.current();
    let end = bars.length;
    if (q.beforeBarId) {
      const at = buffer.indexOf(q.beforeBarId);
      if (at === undefined) throw new ApiError('UNSUPPORTED_OPERATION', 'beforeBarId is not in the retained history.', { details: [{ field: 'beforeBarId', reason: 'Unknown bar.' }] });
      end = at;
    }
    const start = Math.max(0, end - q.limit);
    const page = bars.slice(start, end);
    if (start === 0 && !s.market.canExtendHistory(q.seriesKey)) coverageReasons.push('HISTORY_LIMIT_REACHED');
    const body: SeriesResponse = {
      requestId: req.id,
      series: { ...buffer.identity },
      dataRevision: rev,
      bars: page as SeriesResponse['bars'],
      nextCursor: start > 0 && page[0] ? page[0].id : null,
      coverageReasons,
    };
    return body;
  });

  app.post('/api/v1/investigations', async (req, reply) => {
    const ctx = write(req);
    const body = parseOr400(InvestigationCreateRequest, req.body);
    const inv = s.investigations.create(ctx.sessionId, body.title, body.view);
    const res: InvestigationResponse = { requestId: req.id, investigation: inv };
    return reply.code(201).send(res);
  });

  app.get('/api/v1/investigations/:investigationId', async (req) => {
    const ctx = read(req);
    const { investigationId } = parseOr400(IdParam('investigationId'), req.params) as { investigationId: string };
    const res: InvestigationResponse = { requestId: req.id, investigation: s.investigations.get(ctx.sessionId, investigationId) };
    return res;
  });

  app.patch('/api/v1/investigations/:investigationId', async (req) => {
    const ctx = write(req);
    const { investigationId } = parseOr400(IdParam('investigationId'), req.params) as { investigationId: string };
    const body = parseOr400(InvestigationUpdateRequest, req.body);
    const inv = s.investigations.update(ctx.sessionId, investigationId, body.expectedViewRevision, body.view, body.title);
    const res: InvestigationResponse = { requestId: req.id, investigation: inv };
    return res;
  });

  app.post('/api/v1/investigations/:investigationId/snapshots', async (req, reply) => {
    const ctx = write(req);
    const { investigationId } = parseOr400(IdParam('investigationId'), req.params) as { investigationId: string };
    const body = parseOr400(SnapshotCaptureRequest, req.body);
    const r = s.snapshots.capture(ctx.sessionId, investigationId, body, req.ip);
    const res: SnapshotCaptureResponse = { requestId: req.id, capturedNewerRevision: r.capturedNewerRevision, snapshot: r.snapshot };
    return reply.code(201).send(res);
  });

  app.get('/api/v1/snapshots/:snapshotId', async (req) => {
    const ctx = read(req);
    const { snapshotId } = parseOr400(IdParam('snapshotId'), req.params) as { snapshotId: string };
    const q = parseOr400(PageQuery, req.query);
    const frozen = s.snapshots.load(ctx.sessionId, snapshotId);
    let offset = 0;
    if (q.cursor) {
      const m = /^o(\d{1,6})$/.exec(q.cursor);
      if (!m) throw new ApiError('INVALID_REQUEST', 'Invalid cursor.');
      offset = Number(m[1]);
    }
    const page = frozen.bars.slice(offset, offset + q.limit);
    const end = offset + page.length;
    const res: SnapshotResponse = {
      requestId: req.id,
      snapshot: frozen.snapshot,
      bars: page as SnapshotResponse['bars'],
      nextCursor: end < frozen.bars.length ? `o${end}` : null,
    };
    return res;
  });

  app.post('/api/v1/snapshots/:snapshotId/evaluate', async (req) => {
    const ctx = write(req);
    const { snapshotId } = parseOr400(IdParam('snapshotId'), req.params) as { snapshotId: string };
    return s.evaluations.evaluate(ctx.sessionId, snapshotId, req.body, req.id, req.ip);
  });

  app.get('/api/v1/evaluations/:evaluationId', async (req) => {
    const ctx = read(req);
    const { evaluationId } = parseOr400(IdParam('evaluationId'), req.params) as { evaluationId: string };
    const q = parseOr400(EvalPageQuery, req.query);
    return s.evaluations.read(ctx.sessionId, evaluationId, req.id, q.cursor, q.limit);
  });

  // Observed forward returns after each match of a rule evaluation, from its frozen snapshot. Not a forecast.
  app.get('/api/v1/evaluations/:evaluationId/outcomes', async (req) => {
    const ctx = read(req);
    const { evaluationId } = parseOr400(IdParam('evaluationId'), req.params) as { evaluationId: string };
    const q = parseOr400(OutcomesQuery, req.query);
    return s.evaluations.outcomes(ctx.sessionId, evaluationId, req.id, q.horizons);
  });

  app.get('/api/v1/evidence/:evidenceId', async (req) => {
    const ctx = read(req);
    const { evidenceId } = parseOr400(IdParam('evidenceId'), req.params) as { evidenceId: string };
    return { requestId: req.id, evidence: s.evaluations.evidence(ctx.sessionId, evidenceId) };
  });

  // Planned capabilities answer honestly instead of returning fabricated results.
  const planned = async () => {
    throw new ApiError('FEATURE_NOT_ENABLED', 'This capability is planned but not enabled yet.');
  };
  app.post('/api/v1/interpret', planned);
  app.post('/api/v1/investigations/:investigationId/proposals', planned);
  app.post('/api/v1/proposals/:proposalId/apply', planned);
}
