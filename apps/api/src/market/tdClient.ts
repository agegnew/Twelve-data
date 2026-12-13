import type { CreditGovernor, CreditPriority } from './creditGovernor.ts';
import { isoSeconds } from './intervals.ts';

const DEFAULT_BASE = 'https://api.twelvedata.com';
/**
 * A 429 whose message says the key's credits for the day are used up. Only Twelve Data's documented wording ("run out
 * of API credits for the day") counts: the per-minute message says "for the current minute", and any other 429 is
 * treated as a per-minute limit. A false match would block every request until UTC midnight, and that block is
 * persisted (see creditStore.ts for how an operator clears it).
 */
const DAILY_EXHAUSTED = /for the day/i;

/**
 * Why an upstream call failed:
 * - budget: the local credit governor refused (no request was sent);
 * - rate_limited: the provider answered 429;
 * - forbidden: the key or plan cannot load this (401/403; e.g. the demo key and ETH/USD);
 * - invalid: the provider rejected the request (400/404; e.g. unknown symbol);
 * - network / bad_response: transient, retried with backoff.
 */
export type UpstreamKind = 'budget' | 'rate_limited' | 'forbidden' | 'invalid' | 'network' | 'bad_response';

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly kind: UpstreamKind,
    readonly retryAtMs: number | null = null,
    readonly providerCode: number | null = null,
  ) {
    super(message);
  }
  get rateLimited(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'budget';
  }
  /** The key/plan or request cannot succeed by retrying soon. */
  get permanent(): boolean {
    return this.kind === 'forbidden' || this.kind === 'invalid';
  }
}

export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}
export type FetchLike = (url: string, init: { signal?: AbortSignal }) => Promise<FetchResponseLike>;

export interface TdRow {
  datetime: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume?: string;
}
export type TdMeta = Record<string, string>;

/**
 * Twelve Data REST access for the whole server. Every request is admitted by the credit governor first, so no code
 * path can spend credits without accounting. The API key travels only in the request URL; URLs are never logged and
 * provider messages are scrubbed of the key before they reach logs, statuses or API responses.
 */
export class TwelveDataClient {
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    readonly governor: CreditGovernor,
    opts: { fetch?: FetchLike; baseUrl?: string; timeoutMs?: number } = {},
  ) {
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init) as Promise<FetchResponseLike>);
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  /** The public demo key: only a few symbols work and the price WebSocket refuses it. */
  get usesDemoKey(): boolean {
    return this.apiKey.trim() === '' || this.apiKey.trim() === 'demo';
  }

  private scrub(text: string): string {
    let out = text;
    const key = this.apiKey.trim();
    if (key.length >= 4) out = out.split(key).join('[key]');
    return out.replace(/apikey=[^&\s"]+/gi, 'apikey=[key]').slice(0, 200);
  }

  /** One governed GET. Resolves to the parsed JSON body; throws UpstreamError otherwise. */
  async get(path: string, params: Record<string, string>, priority: CreditPriority, cost = 1): Promise<unknown> {
    const decision = this.governor.take(cost, priority);
    if (!decision.ok) {
      const when = isoSeconds(decision.retryAtMs);
      const msg =
        decision.reason === 'rate_limited'
          ? `Twelve Data rate limit reached; waiting until ${when}`
          : decision.reason === 'provider_day'
            ? `Twelve Data says this key's credits for today are used up; resumes ${when}`
            : decision.reason === 'day'
              ? `Daily Twelve Data credit budget used; resumes ${when}`
              : decision.reason === 'interactive_day'
                ? `Today's share of Twelve Data credits for loading new data is used (the rest keeps live charts updating); resumes ${when}`
                : `Paused to stay within Twelve Data credits per minute; resumes ${when}`;
      throw new UpstreamError(msg, decision.reason === 'rate_limited' || decision.reason === 'provider_day' ? 'rate_limited' : 'budget', decision.retryAtMs);
    }
    const url = new URL(`${this.baseUrl}/${path.replace(/^\//, '')}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('apikey', this.apiKey.trim() || 'demo');

    let status: number;
    let text: string;
    let headers: FetchResponseLike['headers'];
    try {
      const res = await this.fetchImpl(url.toString(), { signal: AbortSignal.timeout(this.timeoutMs) });
      status = res.status;
      headers = res.headers;
      text = await res.text();
    } catch {
      throw new UpstreamError('Twelve Data did not answer in time', 'network');
    }
    const used = Number(headers.get('api-credits-used'));
    const left = Number(headers.get('api-credits-left'));
    this.governor.noteProviderHeaders(headers.get('api-credits-used') !== null && Number.isFinite(used) ? used : null, headers.get('api-credits-left') !== null && Number.isFinite(left) ? left : null);

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const err = body && typeof body === 'object' && !Array.isArray(body) ? (body as { status?: unknown; code?: unknown; message?: unknown }) : null;
    const code = typeof err?.code === 'number' ? err.code : null;
    if (status === 429 || code === 429) {
      if (typeof err?.message === 'string' && DAILY_EXHAUSTED.test(err.message)) {
        const until = this.governor.noteDailyExhausted();
        throw new UpstreamError(`Twelve Data says this key's credits for today are used up; resumes ${isoSeconds(until)}`, 'rate_limited', until, 429);
      }
      const retryAt = this.governor.noteRateLimited();
      throw new UpstreamError(`Twelve Data rate limit reached; waiting until ${isoSeconds(retryAt)}`, 'rate_limited', retryAt, 429);
    }
    const isError = status >= 400 || (err !== null && (err.status === 'error' || (code !== null && code >= 400)));
    if (isError) {
      const message = this.scrub(typeof err?.message === 'string' && err.message ? err.message : `HTTP ${status}`);
      const c = code ?? status;
      if (c === 401 || c === 403) throw new UpstreamError(message, 'forbidden', null, c);
      if (c === 400 || c === 404) throw new UpstreamError(message, 'invalid', null, c);
      throw new UpstreamError(message, c >= 500 ? 'network' : 'bad_response', null, c);
    }
    if (body === null) throw new UpstreamError('Twelve Data sent an unreadable response', 'bad_response');
    return body;
  }

  /** /time_series in ascending order. Intraday datetimes are requested in UTC; daily rows are session dates. */
  async timeSeries(symbol: string, interval: string, opts: { outputsize: number; endDate?: string }, priority: CreditPriority): Promise<{ meta: TdMeta | null; rows: TdRow[] }> {
    const params: Record<string, string> = { symbol, interval, outputsize: String(Math.max(1, Math.min(5000, Math.floor(opts.outputsize)))), order: 'asc' };
    // timezone applies to intraday bars only; daily rows are exchange-local session dates.
    if (interval !== '1day') params.timezone = 'UTC';
    if (opts.endDate) params.end_date = opts.endDate;
    const body = (await this.get('time_series', params, priority)) as { meta?: unknown; values?: unknown };
    const meta = body.meta && typeof body.meta === 'object' ? (Object.fromEntries(Object.entries(body.meta as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as TdMeta) : null;
    const rows = Array.isArray(body.values) ? (body.values.filter((v) => v && typeof v === 'object' && typeof (v as TdRow).datetime === 'string') as TdRow[]) : [];
    return { meta, rows };
  }
}
