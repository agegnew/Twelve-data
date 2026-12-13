// Market routes: instrument search, quote / market state, Twelve Data credit usage. All read-only and session-scoped
// like the other reads; every upstream call is cached and admitted by the registry's credit governor.
import { Id } from '@trace/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter } from '../auth.ts';
import { ApiError, notFound, parseOr400 } from '../errors.ts';
import type { Services } from '../routes.ts';

const SearchQuery = z.object({
  q: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[\p{L}\p{N} .\/:&'-]+$/u, 'Letters, digits, spaces and . / : & \' - only.'),
});
const QuoteQuery = z.object({ seriesKey: Id });
// The governor's counters are free; provider=1 adds Twelve Data's own /api_usage figures, which cost a credit per
// uncached call, so it is opt-in.
const UsageQuery = z.object({ provider: z.enum(['0', '1', 'false', 'true']).default('0') });

export function registerMarketRoutes(app: FastifyInstance, s: Services): void {
  // Every uncached search costs a Twelve Data credit, so each session gets a small allowance on top of the cache.
  const searchLimiter = new RateLimiter(20, 60_000);
  const readLimiter = new RateLimiter(240, 60_000);

  const read = (req: FastifyRequest, limiter: RateLimiter) => {
    const ctx = s.sessions.requireRead(req);
    if (!limiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Too many requests; slow down.', { retryAfterSeconds: 30 });
    return ctx;
  };

  app.get('/api/v1/instruments/search', async (req) => {
    read(req, searchLimiter);
    const { q } = parseOr400(SearchQuery, req.query);
    return { requestId: req.id, ...(await s.market.info.search(q)) };
  });

  app.get('/api/v1/market/quote', async (req) => {
    read(req, readLimiter);
    const { seriesKey } = parseOr400(QuoteQuery, req.query);
    const quote = await s.market.info.quote(seriesKey);
    if (!quote) throw notFound('Series');
    s.market.touch(seriesKey);
    return { requestId: req.id, ...quote };
  });

  app.get('/api/v1/market/usage', async (req) => {
    read(req, readLimiter);
    const { provider } = parseOr400(UsageQuery, req.query);
    return { requestId: req.id, ...(await s.market.info.usage(provider === '1' || provider === 'true')) };
  });
}
