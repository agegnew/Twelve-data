// Typed calls for the AI settings, agent turns, engine descriptions and credit usage, plus one place that turns any
// failure into a plain sentence. Request bodies can contain an API key, so nothing here logs or echoes them.
import type {
  AiProvider,
  AgentFact,
  AgentTurnRequest,
  AgentTurnResponse,
  AiModelsRequest,
  AiModelsResponse,
  AiSettingsResponse,
  AiSettingsUpdate,
  AiTestRequest,
  AiTestResponse,
} from '@trace/contracts';
import { ApiFailure, apiRequest } from '../api.ts';

/** The server answered with a body that is not JSON (e.g. an HTML fallback page): usually a route that is not deployed. */
export class UnexpectedResponse extends Error {}

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  try {
    return await apiRequest<T>(method, path, body, signal);
  } catch (err) {
    if (err instanceof SyntaxError) throw new UnexpectedResponse('The server sent a response Trace could not read.');
    throw err;
  }
}

export function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

export interface Problem {
  code: string;
  status: number;
  message: string;
  /** Trying the same thing again later can work: a network failure, a server error or a retryable 429. */
  retryable: boolean;
}

const PLAIN: Record<string, string> = {
  NETWORK: 'Trace could not be reached. Check your connection and try again.',
  AUTH_REQUIRED: 'This browser session has expired. Reload the page to start a new one.',
  OPERATION_FORBIDDEN: 'This browser session is not allowed to do that. Reload the page and try again.',
  FEATURE_NOT_ENABLED: 'This server does not have that feature turned on.',
  RATE_LIMITED: 'Too many requests in a short time. Wait a minute, then try again.',
  AI_NOT_CONFIGURED: 'No AI provider is connected yet. Add one in Settings.',
  AI_KEY_REJECTED: 'The provider rejected this key.',
  AI_PROVIDER_ERROR: 'The AI provider returned an error. Try again in a moment.',
  UPSTREAM_UNAVAILABLE: 'The provider did not answer. Try again in a moment.',
  STALE_VIEW_REVISION: 'The view changed while this was running.',
  INTERNAL: 'Trace hit an internal error. Try again; if it repeats, reload the page.',
};

// For these codes the server writes a specific, user-facing sentence (and strips any key text from provider errors).
// RATE_LIMITED is one of them: the sentence says which limit applies (a busy engine, an hourly question limit, a
// shared key's budget, a per-session cap), and those differ in whether waiting helps.
const SERVER_WORDED = new Set(['AI_NOT_CONFIGURED', 'AI_KEY_REJECTED', 'AI_PROVIDER_ERROR', 'INVALID_REQUEST', 'NOT_FOUND', 'UPSTREAM_UNAVAILABLE', 'UNSUPPORTED_OPERATION', 'RATE_LIMITED']);

/**
 * Plain-language description of any failure.
 * @param notDeployed sentence to use when the route itself is missing (404 "Route not found" or a non-JSON fallback page).
 */
export function problemOf(err: unknown, notDeployed = 'This part of Trace is not available on this server yet.'): Problem {
  if (err instanceof UnexpectedResponse) return { code: 'NOT_DEPLOYED', status: 0, message: notDeployed, retryable: false };
  if (err instanceof ApiFailure) {
    // A 429 without a JSON body (a proxy's page) is still a rate limit, not a lost connection.
    const code = !err.body && err.status === 429 ? 'RATE_LIMITED' : err.code;
    if (err.status === 404 && (code === 'NETWORK' || /route not found/i.test(err.message))) return { code: 'NOT_DEPLOYED', status: 404, message: notDeployed, retryable: false };
    if (err.status === 0) return { code: 'NETWORK', status: 0, message: PLAIN.NETWORK!, retryable: true };
    const serverText = err.body?.error.message?.trim();
    const message = SERVER_WORDED.has(code) && serverText ? serverText : (PLAIN[code] ?? serverText ?? `The request failed (HTTP ${err.status}).`);
    return { code, status: err.status, message, retryable: err.transient };
  }
  if (isAbort(err)) return { code: 'ABORTED', status: 0, message: 'Stopped.', retryable: true };
  return { code: 'UNKNOWN', status: 0, message: 'Something went wrong in the browser. Reload the page and try again.', retryable: false };
}

// ------------------------------------------------------------------ engine description (no AI)
export interface SnapshotDescription {
  summary: string;
  facts: AgentFact[];
}

function isFact(v: unknown): v is AgentFact {
  if (typeof v !== 'object' || v === null) return false;
  const f = v as Record<string, unknown>;
  return typeof f.id === 'string' && typeof f.label === 'string' && typeof f.value === 'string' && typeof f.unit === 'string' && Array.isArray(f.barIds) && f.barIds.every((b) => typeof b === 'string');
}

/** Accepts the describe payload whether the fact ledger sits at `facts.ledger`, `ledger` or `facts`. */
export function parseDescription(raw: unknown): SnapshotDescription | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.summary !== 'string' || !r.summary.trim()) return null;
  const facts = r.facts as Record<string, unknown> | unknown[] | undefined;
  const ledger: unknown = Array.isArray(facts) ? facts : (facts && typeof facts === 'object' ? facts.ledger : undefined) ?? r.ledger;
  return { summary: r.summary, facts: Array.isArray(ledger) ? ledger.filter(isFact) : [] };
}

// ------------------------------------------------------------------ Twelve Data credit usage
export type CreditUsage =
  | {
      kind: 'counts';
      /** twelve_data: the provider's own /api_usage numbers; trace: what this server counted itself. */
      source: 'twelve_data' | 'trace';
      minuteUsed: number | null;
      minuteLimit: number | null;
      dayUsed: number | null;
      dayLimit: number | null;
    }
  | { kind: 'unavailable'; reason: string };

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return null;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Reads GET /api/v1/market/usage: { status, reason, provider: {currentUsage, planLimit, dailyUsage, planDailyLimit} | null,
 * governor: {perMinute: {used, limit}, perDay: {used, limit}} | null }. Also accepts Twelve Data's raw snake_case fields.
 * Returns null when nothing recognisable is present.
 */
export function parseUsage(raw: unknown): CreditUsage | null {
  const r = obj(raw);
  if (!r) return null;
  if (r.status === 'unavailable') return { kind: 'unavailable', reason: typeof r.reason === 'string' && r.reason ? r.reason : 'Credit use is not reported.' };
  const p = obj(r.provider) ?? (r.current_usage !== undefined ? r : null);
  if (p) {
    const u = {
      minuteUsed: num(p.currentUsage ?? p.current_usage),
      minuteLimit: num(p.planLimit ?? p.plan_limit),
      dayUsed: num(p.dailyUsage ?? p.daily_usage),
      dayLimit: num(p.planDailyLimit ?? p.plan_daily_limit),
    };
    if (u.minuteUsed !== null || u.dayUsed !== null) return { kind: 'counts', source: 'twelve_data', ...u };
  }
  const g = obj(r.governor);
  const minute = obj(g?.perMinute);
  const day = obj(g?.perDay);
  if (minute || day) {
    return { kind: 'counts', source: 'trace', minuteUsed: num(minute?.used), minuteLimit: num(minute?.limit), dayUsed: num(day?.used), dayLimit: num(day?.limit) };
  }
  return null;
}

// ------------------------------------------------------------------ agent turns
/**
 * Fills the extension fields with their empty values when a server omits them, so rendering never meets undefined.
 * A payload without an answer string is not a turn at all.
 */
export function normalizeTurn(raw: unknown): AgentTurnResponse {
  if (typeof raw !== 'object' || raw === null || typeof (raw as { answer?: unknown }).answer !== 'string') {
    throw new UnexpectedResponse('The agent turn had no answer.');
  }
  const r = raw as Partial<AgentTurnResponse> & { answer: string };
  const nc = r.numberCheck;
  return {
    ...r,
    requestId: r.requestId ?? '',
    snapshotId: r.snapshotId ?? '',
    viewRevision: r.viewRevision ?? 0,
    status: r.status ?? 'answered',
    answer: r.answer,
    evidenceIds: Array.isArray(r.evidenceIds) ? r.evidenceIds : [],
    toolTrace: Array.isArray(r.toolTrace) ? r.toolTrace.map((t) => ({ ...t, evidenceIds: Array.isArray(t.evidenceIds) ? t.evidenceIds : [] })) : [],
    needsOriginalView: r.needsOriginalView === true,
    turnId: r.turnId ?? '',
    // Never guessed: a missing provider or model stays empty and the trace says "not reported".
    provider: r.provider as AiProvider,
    model: r.model ?? '',
    latencyMs: typeof r.latencyMs === 'number' ? r.latencyMs : 0,
    toolLatencyMs: Array.isArray(r.toolLatencyMs) ? r.toolLatencyMs : [],
    facts: Array.isArray(r.facts) ? r.facts.filter(isFact) : [],
    numberCheck: nc && typeof nc.total === 'number' ? { verified: nc.verified ?? 0, total: nc.total, unverified: Array.isArray(nc.unverified) ? nc.unverified : [] } : { verified: 0, total: 0, unverified: [] },
  };
}

// ------------------------------------------------------------------ endpoints
export const aiApi = {
  settings: (signal?: AbortSignal) => call<AiSettingsResponse>('GET', '/api/v1/ai/settings', undefined, signal),
  saveSettings: (body: AiSettingsUpdate) => call<AiSettingsResponse>('PUT', '/api/v1/ai/settings', body),
  /** May answer 204; then the caller reloads the settings. */
  removeSettings: () => call<AiSettingsResponse | null>('DELETE', '/api/v1/ai/settings'),
  models: (body: AiModelsRequest, signal?: AbortSignal) => call<AiModelsResponse>('POST', '/api/v1/ai/models', body, signal),
  test: (body: AiTestRequest, signal?: AbortSignal) => call<AiTestResponse>('POST', '/api/v1/ai/test', body, signal),
  turn: async (body: AgentTurnRequest, signal?: AbortSignal): Promise<AgentTurnResponse> => normalizeTurn(await call<unknown>('POST', '/api/v1/agent/turns', body, signal)),
  describe: async (snapshotId: string, signal?: AbortSignal): Promise<SnapshotDescription> => {
    const raw = await call<unknown>('GET', `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/describe`, undefined, signal);
    const parsed = parseDescription(raw);
    if (!parsed) throw new UnexpectedResponse('The engine description had no summary.');
    return parsed;
  },
  /**
   * provider=1 asks for Twelve Data's own /api_usage figures (the server falls back to its own counters when it has
   * none). Only Settings → Data asks for them, when the person opens it: each uncached read costs one credit. The
   * always-on status bar reads the free counters with provider=0.
   */
  usage: async (signal?: AbortSignal): Promise<CreditUsage | null> => parseUsage(await call<unknown>('GET', '/api/v1/market/usage?provider=1', undefined, signal)),
};
