import type {
  ApiErrorBody,
  InstrumentsResponse,
  Investigation,
  InvestigationResponse,
  NextCloseEvaluationResponse,
  OutcomesResponse,
  QueryEvaluationResponse,
  SeriesResponse,
  SessionResponse,
  SnapshotCaptureRequest,
  SnapshotCaptureResponse,
  SnapshotResponse,
  ViewDocument,
} from '@trace/contracts';

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody | null,
    /** The server's Retry-After in seconds, when it sent one. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(body?.error.message ?? `Request failed (${status})`);
  }
  get code(): string {
    return this.body?.error.code ?? 'NETWORK';
  }
  /**
   * Worth trying again after a pause: no answer at all, a timeout, a server error, or a 429 the server marks
   * retryable. A 429 with retryable:false (a per-session cap) and every other 4xx repeat on every retry.
   */
  get transient(): boolean {
    if (this.status === 0 || this.status === 408 || this.status >= 500) return true;
    if (this.status === 429) return this.body?.error.retryable !== false;
    return false;
  }
}

function retryAfterOf(res: Response): number | null {
  const raw = res.headers?.get('retry-after')?.trim();
  return raw && /^\d{1,6}$/.test(raw) ? Number(raw) : null;
}

function isErrorBody(v: unknown): v is ApiErrorBody {
  const err = (v as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return typeof err?.code === 'string' && typeof err.message === 'string';
}

const STORAGE_KEY = 'trace.session.v1';
let csrfToken: string | null = null;

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;
  let res: Response;
  let text: string;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', signal });
    text = await res.text();
  } catch (err) {
    // The caller's own abort stays an AbortError. Anything else (offline, a deadline's TimeoutError, a body cut off
    // while it was read) is a network failure.
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiFailure(0, null);
  }
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // A proxy error page or truncated body: report the status, never a parse exception.
    throw new ApiFailure(res.status, null);
  }
  if (!res.ok) throw new ApiFailure(res.status, isErrorBody(json) ? json : null, retryAfterOf(res));
  return json as T;
}

export interface Remembered {
  csrfToken: string;
  investigationId: string;
}

export function remembered(): Remembered | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Remembered) : null;
  } catch {
    return null;
  }
}
export function remember(r: Remembered | null): void {
  if (r) localStorage.setItem(STORAGE_KEY, JSON.stringify(r));
  else localStorage.removeItem(STORAGE_KEY);
}
/** Same-origin JSON request with the session cookie and CSRF header; throws ApiFailure on non-2xx. */
export const apiRequest = request;

export function useCsrf(token: string): void {
  csrfToken = token;
}

export const api = {
  createSession: () => request<SessionResponse>('POST', '/api/v1/session'),
  instruments: () => request<InstrumentsResponse>('GET', '/api/v1/instruments'),
  series: (seriesKey: string, beforeBarId?: string, limit = 500) =>
    request<SeriesResponse>('GET', `/api/v1/series?seriesKey=${encodeURIComponent(seriesKey)}&limit=${limit}${beforeBarId ? `&beforeBarId=${encodeURIComponent(beforeBarId)}` : ''}`),
  createInvestigation: (title: string, view: ViewDocument) => request<InvestigationResponse>('POST', '/api/v1/investigations', { title, view }),
  getInvestigation: (id: string, signal?: AbortSignal) => request<InvestigationResponse>('GET', `/api/v1/investigations/${id}`, undefined, signal),
  updateInvestigation: (id: string, expectedViewRevision: number, view: ViewDocument, signal?: AbortSignal) =>
    request<InvestigationResponse>('PATCH', `/api/v1/investigations/${id}`, { expectedViewRevision, view }, signal),
  capture: (investigationId: string, body: SnapshotCaptureRequest, signal?: AbortSignal) =>
    request<SnapshotCaptureResponse>('POST', `/api/v1/investigations/${investigationId}/snapshots`, body, signal),
  snapshot: (id: string, cursor?: string, signal?: AbortSignal) =>
    request<SnapshotResponse>('GET', `/api/v1/snapshots/${id}?limit=5000${cursor ? `&cursor=${cursor}` : ''}`, undefined, signal),
  evaluate: (snapshotId: string, body: unknown, signal?: AbortSignal) =>
    request<QueryEvaluationResponse>('POST', `/api/v1/snapshots/${snapshotId}/evaluate`, body, signal),
  evaluation: (id: string, cursor?: string, signal?: AbortSignal) =>
    request<QueryEvaluationResponse>('GET', `/api/v1/evaluations/${id}${cursor ? `?cursor=${cursor}` : ''}`, undefined, signal),
  /** F09: stores an immutable next_close evaluation on the snapshot. The assumed price never enters bars. */
  evaluateNextClose: (snapshotId: string, body: NextCloseEvaluationBody, signal?: AbortSignal) =>
    request<NextCloseEvaluationResponse>('POST', `/api/v1/snapshots/${encodeURIComponent(snapshotId)}/evaluate`, body, signal),
  /** Reads a stored evaluation whose operation is expected to be next_close (checked by the caller). */
  nextCloseEvaluation: (id: string, signal?: AbortSignal) =>
    request<NextCloseEvaluationResponse | QueryEvaluationResponse>('GET', `/api/v1/evaluations/${encodeURIComponent(id)}`, undefined, signal),
  outcomes: (evaluationId: string, horizons: readonly number[], signal?: AbortSignal) =>
    request<OutcomesResponse>('GET', `/api/v1/evaluations/${encodeURIComponent(evaluationId)}/outcomes?horizons=${horizons.join(',')}`, undefined, signal),
};

/** Request body for a next_close evaluation (all fields explicit; the server also applies these defaults). */
export interface NextCloseEvaluationBody {
  kind: 'next_close';
  anchorBarId: string;
  period: number;
  assumedNextClose: string;
  barPolicy: 'ended_provider_reconciled';
  gapPolicy: 'require_covered_window' | 'available_bars';
}

export type { Investigation };
