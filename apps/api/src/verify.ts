// "Verified by Twelve Data" (S1): compare the engine's indicator values on a frozen snapshot with Twelve Data's own
// /sma, /ema, /rsi or /bbands for the same bars. Input bars are checked first (their OHLC must equal ours exactly), so a
// difference in the indicator is never explained away by different inputs. One provider credit per uncached check,
// spent at 'background' priority, so the credit governor keeps its reserve for the live chart feed, and capped per
// session, per address and server-wide (VERIFY_LIMITS) so checks can never drain the shared daily budget.
import { Id, NonnegativeDecimalStr, type Bar, type Snapshot } from '@trace/contracts';
import { bollingerSeries, D, emaSeries, parseDecimal, rsiSeries, smaSeries, toDecimalString, type BollingerPoint, type Dec } from '@trace/engine';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RateLimiter, refundAll, takeAll, type BudgetPair } from './auth.ts';
import { ApiError, parseOr400 } from './errors.ts';
import { sha256Hex } from './ids.ts';
import type { CreditGovernor } from './market/creditGovernor.ts';
import { TwelveDataClient, UpstreamError, type FetchLike } from './market/tdClient.ts';
import type { Services } from './routes.ts';

const TWELVE_DATA_REST = 'https://api.twelvedata.com';
const MAX_OUTPUT = 5000;
const HALF_PERCENT = new D('0.5');

export const VerifyRequest = z
  .strictObject({
    indicator: z.enum(['sma', 'ema', 'rsi', 'bbands']),
    period: z.number().int().min(2).max(500),
    k: NonnegativeDecimalStr.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.indicator === 'rsi' && v.period > 100) ctx.addIssue({ code: 'custom', path: ['period'], message: 'RSI period must be 2..100.' });
    if (v.indicator !== 'bbands' && v.k !== undefined) ctx.addIssue({ code: 'custom', path: ['k'], message: 'k applies to bbands only.' });
  });
export type VerifyRequest = z.infer<typeof VerifyRequest>;

export interface VerifyResult {
  snapshotId: string;
  provider: 'twelve_data';
  endpoint: string;
  indicator: VerifyRequest['indicator'];
  params: { period: number; k?: string };
  /** Bars whose OHLC equals Twelve Data's and where both sides have a value. */
  compared: number;
  /** Bars with no Twelve Data row, or a null value on either side (warm-up). */
  skippedNoData: number;
  /** Bars whose OHLC differs from Twelve Data's (e.g. live-aggregated, not yet reconciled): excluded, never passed. */
  inputMismatches: number;
  /** Compared points where our value rounded half-even to their decimal places equals theirs. */
  exactAtTheirPrecision: number;
  /** Compared points within 0.5 % of their value. */
  withinHalfPercent: number;
  /** Compared points within one unit of their last decimal place (absorbs floating-point rounding on their side). */
  withinLastDigit: number;
  /** Consecutive exact points ending at the newest compared bar (recursive indicators converge over time). */
  trailingExact: number;
  /** Twelve Data's usual decimal places for this indicator (values are compared at max(own, usual) places). */
  decimalPlaces: number | null;
  maxAbsDiff: string | null;
  maxRelDiffPct: string | null;
  status: 'verified' | 'differences' | 'unavailable';
  message: string;
  requestUrlWithoutKey: string;
  responseSha256: string | null;
  verifiedAt: string;
}

type FetchFn = (input: string, init: { signal?: AbortSignal }) => Promise<Response>;

export interface VerifyDeps {
  /** The server's Twelve Data credit governor (MarketRegistry.governor); every check is admitted by it. */
  governor: CreditGovernor;
  /** Injected in tests; defaults to the global fetch resolved at call time. */
  fetch?: FetchFn;
  now?: () => Date;
  /** Called when the governor admitted the request and it is sent to Twelve Data (a credit is spent from then on). */
  onRequestSent?: () => void;
}

// ------------------------------------------------------------------------------------------------ cache

const MAX_CACHE = 500;
const cache = new Map<string, VerifyResult>();
const inFlight = new Map<string, Promise<VerifyResult>>();

const cacheKey = (snapshotId: string, r: VerifyRequest) => `${snapshotId}|${r.indicator}|${r.period}|${r.indicator === 'bbands' ? (r.k ?? '2') : ''}`;

/**
 * Completed checks for a snapshot (snapshots are immutable, so a result never goes stale). The caller must already
 * have authorized access to the snapshot; used by agent tools so answers can cite the verification.
 */
export function cachedVerifications(snapshotId: string): VerifyResult[] {
  const prefix = `${snapshotId}|`;
  return [...cache.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);
}

// ------------------------------------------------------------------------------------------------ comparison

/** Twelve Data datetime (UTC because timezone=UTC is requested) and bar time mapped to one comparable key. */
function tdKey(datetime: string): string | null {
  const s = datetime.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `d:${s}`;
  const ms = Date.parse(`${s.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? `i:${ms}` : null;
}
function barKey(bar: Bar): string {
  return bar.time.kind === 'session_date' ? `d:${bar.time.date}` : `i:${Date.parse(bar.time.timestamp)}`;
}
function tdDateTime(iso: string): string {
  return iso.replace('T', ' ').replace(/(\.\d+)?Z$/, '');
}
function decimalPlaces(s: string): number {
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
}

/**
 * Twelve Data formats one field inconsistently (mostly 5 dp, sometimes trailing zeros stripped, sometimes 7 dp).
 * Comparing at a stripped string's own precision would be lenient, so each value is compared at the larger of its
 * own decimal places and the field's most common decimal places in this response.
 */
function usualDecimalPlaces(rows: readonly TdRow[], field: string): number {
  const counts = new Map<number, number>();
  for (const row of rows) {
    const v = row[field];
    if (typeof v === 'string' && v.trim()) counts.set(decimalPlaces(v.trim()), (counts.get(decimalPlaces(v.trim())) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = -1;
  for (const [dp, n] of counts) if (n > bestCount || (n === bestCount && dp > best)) [best, bestCount] = [dp, n];
  return best;
}

type TdRow = Record<string, unknown> & { datetime?: unknown };

const OUTPUT_FIELDS: Record<VerifyRequest['indicator'], string[]> = {
  sma: ['sma'],
  ema: ['ema'],
  rsi: ['rsi'],
  bbands: ['upper_band', 'middle_band', 'lower_band'],
};

function ourSeries(bars: readonly Bar[], r: VerifyRequest): Array<string[] | null> {
  const closes = bars.map((b) => b.close);
  const one = (series: Array<string | null>) => series.map((v) => (v === null ? null : [v]));
  if (r.indicator === 'sma') return one(smaSeries(closes, r.period));
  if (r.indicator === 'ema') return one(emaSeries(closes, r.period));
  if (r.indicator === 'rsi') return one(rsiSeries(closes, r.period));
  return bollingerSeries(closes, r.period, r.k ?? '2').map((p: BollingerPoint | null) => (p === null ? null : [p.upper, p.mid, p.lower]));
}

function sameOhlc(bar: Bar, row: TdRow): boolean {
  for (const f of ['open', 'high', 'low', 'close'] as const) {
    const theirs = typeof row[f] === 'string' || typeof row[f] === 'number' ? parseDecimal(String(row[f]).trim()) : null;
    const ours = parseDecimal(bar[f]);
    if (theirs === null || ours === null || !theirs.eq(ours)) return false;
  }
  return true;
}

interface Comparison {
  compared: number;
  skippedNoData: number;
  inputMismatches: number;
  exact: number;
  within: number;
  lastDigit: number;
  trailingExact: number;
  dp: number | null;
  maxAbs: Dec | null;
  maxRel: Dec | null;
}

export function compareWithTwelveData(bars: readonly Bar[], rows: readonly TdRow[], r: VerifyRequest): Comparison {
  const byKey = new Map<string, TdRow>();
  for (const row of rows) {
    const k = typeof row.datetime === 'string' ? tdKey(row.datetime) : null;
    if (k) byKey.set(k, row);
  }
  const ours = ourSeries(bars, r);
  const fields = OUTPUT_FIELDS[r.indicator];
  const usual = fields.map((f) => usualDecimalPlaces(rows, f));
  const c: Comparison = { compared: 0, skippedNoData: 0, inputMismatches: 0, exact: 0, within: 0, lastDigit: 0, trailingExact: 0, dp: null, maxAbs: null, maxRel: null };
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    const row = byKey.get(barKey(bar));
    if (!row) {
      c.skippedNoData++;
      continue;
    }
    if (!sameOhlc(bar, row)) {
      c.inputMismatches++;
      continue;
    }
    const mine = ours[i];
    const theirsRaw = fields.map((f) => (typeof row[f] === 'string' || typeof row[f] === 'number' ? String(row[f]).trim() : null));
    const theirs = theirsRaw.map((v) => (v === null ? null : parseDecimal(v)));
    if (!mine || theirs.some((v) => v === null)) {
      c.skippedNoData++;
      continue;
    }
    c.compared++;
    let exact = true;
    let within = true;
    let lastDigit = true;
    for (let j = 0; j < fields.length; j++) {
      const t = theirs[j]!;
      const dp = Math.max(decimalPlaces(theirsRaw[j]!), usual[j]!);
      c.dp = Math.max(c.dp ?? 0, usual[j]!);
      const o = new D(mine[j]!);
      const rounded = o.toDecimalPlaces(dp, D.ROUND_HALF_EVEN);
      if (!rounded.eq(t)) exact = false;
      if (rounded.minus(t).abs().greaterThan(new D(1).div(new D(10).pow(dp)))) lastDigit = false;
      const abs = o.minus(t).abs();
      if (c.maxAbs === null || abs.greaterThan(c.maxAbs)) c.maxAbs = abs;
      if (!t.isZero()) {
        const rel = abs.div(t.abs()).times(100);
        if (c.maxRel === null || rel.greaterThan(c.maxRel)) c.maxRel = rel;
        if (rel.greaterThan(HALF_PERCENT)) within = false;
      } else if (!abs.isZero()) within = false;
    }
    if (exact) {
      c.exact++;
      c.trailingExact++;
    } else c.trailingExact = 0;
    if (within) c.within++;
    if (lastDigit) c.lastDigit++;
  }
  return c;
}

function scrub(message: string, apiKey: string): string {
  const cleaned = apiKey.length >= 4 ? message.split(apiKey).join('***') : message;
  return cleaned.replace(/apikey=[^&\s]+/gi, 'apikey=***').slice(0, 240);
}

/** Calls Twelve Data once and compares. Never throws for upstream problems: they become status 'unavailable'. */
export async function verifySnapshot(snapshot: Snapshot, bars: readonly Bar[], r: VerifyRequest, apiKey: string, deps: VerifyDeps): Promise<VerifyResult> {
  const now = deps.now ?? (() => new Date());
  const params: Record<string, string> = {
    symbol: snapshot.series.symbol,
    interval: snapshot.series.interval,
    time_period: String(r.period),
    series_type: 'close',
  };
  if (r.indicator === 'bbands') {
    params.sd = r.k ?? '2';
    params.ma_type = 'SMA';
  }
  // end_date at the last bar's close aligns their window with the snapshot whether they treat it as inclusive or not;
  // one extra row is requested so the last snapshot bar is included either way.
  const last = bars[bars.length - 1];
  if (last?.endAt) params.end_date = tdDateTime(last.endAt);
  params.outputsize = String(Math.min(MAX_OUTPUT, Math.max(1, bars.length + 1)));
  params.order = 'asc';
  // Intraday datetimes in UTC; daily rows are exchange-local session dates (same rule as the market feed).
  if (snapshot.series.interval !== '1day') params.timezone = 'UTC';
  params.include_ohlc = 'true';
  const shown = new URL(`${TWELVE_DATA_REST}/${r.indicator}`);
  for (const [k, v] of Object.entries(params)) shown.searchParams.set(k, v);

  const base = {
    snapshotId: snapshot.id,
    provider: 'twelve_data' as const,
    endpoint: `/${r.indicator}`,
    indicator: r.indicator,
    params: r.indicator === 'bbands' ? { period: r.period, k: r.k ?? '2' } : { period: r.period },
    requestUrlWithoutKey: shown.toString(),
  };
  const unavailable = (message: string, responseSha256: string | null): VerifyResult => ({
    ...base,
    compared: 0,
    skippedNoData: 0,
    inputMismatches: 0,
    exactAtTheirPrecision: 0,
    withinHalfPercent: 0,
    withinLastDigit: 0,
    trailingExact: 0,
    decimalPlaces: null,
    maxAbsDiff: null,
    maxRelDiffPct: null,
    status: 'unavailable',
    message,
    responseSha256,
    verifiedAt: now().toISOString(),
  });

  // The governed client spends and accounts the credit and scrubs the key; the tee keeps the raw body for its hash.
  let raw: string | null = null;
  const fetchFn: FetchFn = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const tee: FetchLike = async (url, init) => {
    deps.onRequestSent?.();
    const res = await fetchFn(url, init);
    const text = await res.text();
    raw = text;
    return { status: res.status, headers: res.headers, text: async () => text };
  };
  const client = new TwelveDataClient(apiKey, deps.governor, { fetch: tee, baseUrl: TWELVE_DATA_REST });
  let body: { values?: unknown };
  try {
    // 'background' priority: a check is optional, so the governor's reserve keeps credits for the polls that keep
    // the live chart current and for first history loads; when the budget is tight the check is 'unavailable'.
    body = (await client.get(r.indicator, params, 'background')) as { values?: unknown };
  } catch (err) {
    const hash = raw === null ? null : sha256Hex(raw);
    if (!(err instanceof UpstreamError)) return unavailable('Twelve Data could not be reached.', hash);
    const fromProvider = err.kind === 'forbidden' || err.kind === 'invalid' || err.kind === 'bad_response';
    return unavailable(scrub(fromProvider ? `Twelve Data: ${err.message}` : err.message, apiKey), hash);
  }
  const responseSha256 = raw === null ? null : sha256Hex(raw);
  if (!Array.isArray(body.values)) return unavailable('Twelve Data returned no values for this request.', responseSha256);

  const c = compareWithTwelveData(bars, body.values as TdRow[], r);
  const label = `Twelve Data /${r.indicator}`;
  const dpText = c.dp === null ? '' : ` at ${c.dp} dp`;
  const skipped = c.inputMismatches ? ` ${c.inputMismatches} bar${c.inputMismatches === 1 ? '' : 's'} excluded because their OHLC differs from Twelve Data's.` : '';
  let status: VerifyResult['status'];
  let message: string;
  if (c.compared === 0) {
    status = 'unavailable';
    message = `No point could be compared with ${label}: ${c.inputMismatches} bars had different OHLC and ${c.skippedNoData} had no value on one side.`;
  } else if (c.exact === c.compared) {
    status = 'verified';
    message = `Matches ${label} · ${c.exact} of ${c.compared} points equal${dpText}.${skipped}`;
  } else {
    status = 'differences';
    const recursive = r.indicator === 'ema' || r.indicator === 'rsi';
    // Display only: three significant digits, so a tiny relative difference never prints as "0%".
    const relText = c.maxRel ? ` (${c.maxRel.toSignificantDigits(3, D.ROUND_HALF_EVEN).toString()}%)` : '';
    const convergence = !recursive
      ? ''
      : c.trailingExact > 0
        ? ` ${r.indicator.toUpperCase()} is recursive: early values depend on history before the snapshot; the last ${c.trailingExact} points are exact.`
        : ` ${r.indicator.toUpperCase()} is recursive: its values depend on history before the snapshot, so none is exact yet; a longer snapshot converges.`;
    message =
      `${c.exact} of ${c.compared} points equal ${label}${dpText}; ${c.lastDigit} within one unit of the last decimal; ` +
      `largest difference ${c.maxAbs ? toDecimalString(c.maxAbs) : 'n/a'}${relText}; ${c.within} of ${c.compared} within 0.5%.` +
      convergence +
      skipped;
  }
  return {
    ...base,
    compared: c.compared,
    skippedNoData: c.skippedNoData,
    inputMismatches: c.inputMismatches,
    exactAtTheirPrecision: c.exact,
    withinHalfPercent: c.within,
    withinLastDigit: c.lastDigit,
    trailingExact: c.trailingExact,
    decimalPlaces: c.dp,
    maxAbsDiff: c.maxAbs ? toDecimalString(c.maxAbs) : null,
    maxRelDiffPct: c.maxRel ? toDecimalString(c.maxRel) : null,
    status,
    message,
    responseSha256,
    verifiedAt: now().toISOString(),
  };
}

// ------------------------------------------------------------------------------------------------ route

/**
 * Uncached checks (each spends one Twelve Data credit) allowed per window. Cached results are always served, and a
 * check that never reached Twelve Data (the credit governor held it back) is given back to every budget. One address
 * may use at most half of the server's minute and a quarter of its day.
 */
export const VERIFY_LIMITS = {
  perSessionPerMinute: 10,
  perSessionPerDay: 30,
  perAddressPerMinute: 2,
  perAddressPerDay: 30,
  serverPerMinute: 4,
  serverPerDay: 120,
} as const;

export function registerVerifyRoutes(app: FastifyInstance, s: Services, deps: Omit<VerifyDeps, 'governor' | 'onRequestSent'> = {}): void {
  const L = VERIFY_LIMITS;
  const sessionMinute = new RateLimiter(L.perSessionPerMinute, 60_000);
  const sessionDay = new RateLimiter(L.perSessionPerDay, 86_400_000);
  const addressMinute = new RateLimiter(L.perAddressPerMinute, 60_000);
  const addressDay = new RateLimiter(L.perAddressPerDay, 86_400_000);
  const serverMinute = new RateLimiter(L.serverPerMinute, 60_000);
  const serverDay = new RateLimiter(L.serverPerDay, 86_400_000);
  /**
   * Counts one uncached check against every budget and returns what was taken (for a refund), or throws 429 naming
   * the exhausted budget (nothing is counted).
   */
  const admitCheck = (sessionId: string, ip: string): BudgetPair[] => {
    const budgets = [
      [sessionMinute, sessionId, `At most ${L.perSessionPerMinute} Twelve Data checks per minute per session.`],
      [addressMinute, ip, `At most ${L.perAddressPerMinute} Twelve Data checks per minute per address.`],
      [serverMinute, 'server', `At most ${L.serverPerMinute} Twelve Data checks per minute on this server, so the live chart keeps its credits.`],
      [sessionDay, sessionId, `At most ${L.perSessionPerDay} Twelve Data checks per day per session.`],
      [addressDay, ip, `At most ${L.perAddressPerDay} Twelve Data checks per day per address.`],
      [serverDay, 'server', `This server's daily allowance of ${L.serverPerDay} Twelve Data checks is used, so the live chart keeps its credits.`],
    ] as const;
    const pairs = budgets.map(([limiter, key]) => [limiter, key] as const);
    const refused = takeAll(pairs);
    if (refused < 0) return pairs;
    const [limiter, key, message] = budgets[refused]!;
    throw new ApiError('RATE_LIMITED', `${message} Results already checked are still served.`, { retryAfterSeconds: limiter.retryAfterSeconds(key) });
  };

  app.post('/api/v1/snapshots/:snapshotId/verify', async (req) => {
    const ctx = s.sessions.requireWrite(req);
    const { snapshotId } = parseOr400(z.object({ snapshotId: Id }), req.params);
    const body = parseOr400(VerifyRequest, req.body);
    const frozen = s.snapshots.load(ctx.sessionId, snapshotId);
    const series = frozen.snapshot.series;
    if (series.provider !== 'twelve_data') {
      throw new ApiError('UNSUPPORTED_OPERATION', 'Only Twelve Data series can be checked against Twelve Data; this snapshot is of the synthetic demo series.', {
        details: [{ field: 'snapshotId', reason: `Series provider is ${series.provider}.` }],
      });
    }
    const key = cacheKey(snapshotId, body);
    const hit = cache.get(key);
    if (hit) return { requestId: req.id, cached: true, ...hit };

    let pending = inFlight.get(key);
    if (!pending) {
      const taken = admitCheck(ctx.sessionId, req.ip);
      let sent = false;
      pending = verifySnapshot(frozen.snapshot, frozen.bars, body, s.config.twelveDataApiKey, { governor: s.market.governor, ...deps, onRequestSent: () => (sent = true) })
        .then((result) => {
          // Held back by the credit governor before any request went out: no credit was spent, so nothing is counted.
          if (!sent) refundAll(taken);
          return result;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    const result = await pending;
    // Snapshots are immutable, so a completed comparison stays true; upstream failures are not cached.
    if (result.status !== 'unavailable') {
      cache.set(key, result);
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
    }
    return { requestId: req.id, cached: false, ...result };
  });
}
