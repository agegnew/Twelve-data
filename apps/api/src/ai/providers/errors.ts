// Maps provider SDK failures to short, plain-language messages. Provider text is never trusted verbatim: anything that
// resembles the caller's key is removed before a message is returned or logged.
import { AI_PROVIDER_LABEL, type AiProvider } from '@trace/contracts';
import { ApiError } from '../../errors.ts';

/** What an adapter could read from its SDK's error object. */
export interface ProviderErrorInfo {
  status?: number;
  /** Machine code: OpenAI `code`, Anthropic `error_code`, Gemini ErrorInfo reason or status string. */
  code?: string | null;
  /** Error category: OpenAI/Anthropic `type`, Gemini status string. */
  type?: string | null;
  message?: string | null;
  retryAfterSeconds?: number;
  timedOut?: boolean;
}

export type FailureKind = 'key_rejected' | 'blocked' | 'no_credit' | 'rate_limited' | 'model_unavailable' | 'timeout' | 'provider_error';

export class ProviderFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly status?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ProviderFailure';
  }
}

export interface FailureContext {
  provider: AiProvider;
  apiKey: string;
  timeoutSeconds: number;
}

const BILLING_CODE = /insufficient_quota|credit_balance|billing|spend_limit|payment_required/i;

/** Classifies normalized error facts into one of the user-facing failure kinds. */
export function classifyProviderError(info: ProviderErrorInfo, ctx: FailureContext): ProviderFailure {
  const { status } = info;
  const code = `${info.code ?? ''} ${info.type ?? ''}`;
  if (info.timedOut) return new ProviderFailure('timeout', `No answer within ${ctx.timeoutSeconds} s.`, status);
  if (status === 401 || /API_KEY_INVALID|authentication_error|invalid_api_key/i.test(code) || (status === 400 && /API key not valid/i.test(info.message ?? ''))) {
    return new ProviderFailure('key_rejected', 'The provider rejected this key.', status);
  }
  if (status === 402 || BILLING_CODE.test(code)) return new ProviderFailure('no_credit', 'No credit on this account.', status);
  if (status === 403) return new ProviderFailure('blocked', 'This key is blocked (region or reported leaked).', status);
  if (status === 429) {
    const wait = Math.min(Math.max(Math.ceil(info.retryAfterSeconds ?? 20), 1), 3600);
    return new ProviderFailure('rate_limited', `Rate limited by the provider. Try again in ${wait} s.`, status, wait);
  }
  if (status === 404) return new ProviderFailure('model_unavailable', 'This model is not available to your key.', status);
  const detail = cleanProviderMessage(info.message ?? '', ctx.apiKey);
  const label = AI_PROVIDER_LABEL[ctx.provider];
  const prefix = status ? `${label} answered with an error (${status})` : `${label} could not be reached`;
  return new ProviderFailure('provider_error', detail ? `${prefix}: ${detail}` : `${prefix}.`, status);
}

/** Errors that are not SDK API errors: aborts and timeouts from our own deadlines, network failures, bugs. */
export function genericErrorInfo(err: unknown): ProviderErrorInfo {
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') return { timedOut: true };
    return { message: err.message };
  }
  return { message: typeof err === 'string' ? err : '' };
}

/** Short, single-line, key-free version of provider error text. */
export function cleanProviderMessage(text: string, apiKey: string): string {
  const scrubbed = scrubSecret(text.slice(0, 2000), apiKey).replace(/\s+/g, ' ').trim();
  return scrubbed.length > 200 ? `${scrubbed.slice(0, 199)}…` : scrubbed;
}

const KEY_SHAPED = /\b(?:sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{10,}|[A-Za-z0-9_-]*\*{3,}[A-Za-z0-9_*-]*)/g;
const MIN_SHARED_RUN = 6;

/**
 * Removes the key and anything that shares a run of 6+ characters with it (providers echo masked prefixes and
 * suffixes such as "sk-abc***wxyz"), plus generic key-shaped tokens.
 */
export function scrubSecret(text: string, apiKey: string): string {
  let out = text;
  const key = apiKey.trim();
  if (key) {
    out = out.split(key).join('[redacted]');
    out = out.replace(/[A-Za-z0-9_\-.*]{6,}/g, (token) => (sharesRun(token, key, MIN_SHARED_RUN) ? '[redacted]' : token));
  }
  return out.replace(KEY_SHAPED, '[redacted]');
}

function sharesRun(token: string, key: string, min: number): boolean {
  for (let i = 0; i + min <= token.length; i++) {
    if (key.includes(token.slice(i, i + min))) return true;
  }
  return false;
}

/** For endpoints whose success shape has no ok flag (model listing): provider failures become API errors. */
export function failureToApiError(f: ProviderFailure): ApiError {
  switch (f.kind) {
    case 'key_rejected':
    case 'blocked':
      return new ApiError('AI_KEY_REJECTED', f.message);
    case 'rate_limited':
      return new ApiError('RATE_LIMITED', f.message, { retryable: true, ...(f.retryAfterSeconds ? { retryAfterSeconds: f.retryAfterSeconds } : {}) });
    case 'timeout':
      return new ApiError('AI_PROVIDER_ERROR', f.message, { retryable: true });
    default:
      return new ApiError('AI_PROVIDER_ERROR', f.message, { retryable: false });
  }
}

/** Seconds from a Retry-After style header value (seconds or HTTP date) or a retry-after-ms value. */
export function retryAfterFromHeaders(headers: Headers | undefined | null): number | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const ms = Number(headers.get('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : undefined;
}
