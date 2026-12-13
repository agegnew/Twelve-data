import type { ApiErrorBody, ErrorCode } from '@trace/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

const STATUS: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  AUTH_REQUIRED: 401,
  OPERATION_FORBIDDEN: 403,
  NOT_FOUND: 404,
  STALE_VIEW_REVISION: 409,
  STALE_DATA_REVISION: 409,
  UNSUPPORTED_OPERATION: 422,
  FEATURE_NOT_ENABLED: 422,
  RATE_LIMITED: 429,
  UPSTREAM_UNAVAILABLE: 503,
  INTERNAL: 500,
  AI_NOT_CONFIGURED: 422,
  AI_KEY_REJECTED: 422,
  AI_PROVIDER_ERROR: 502,
};

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extra: { retryable?: boolean; currentViewRevision?: number; details?: Array<{ field: string; reason: string }>; retryAfterSeconds?: number } = {},
  ) {
    super(message);
  }
  get status(): number {
    return STATUS[this.code];
  }
}

export const notFound = (what = 'Resource') => new ApiError('NOT_FOUND', `${what} not found.`);

export function zodDetails(err: z.ZodError): Array<{ field: string; reason: string }> {
  return err.issues.slice(0, 20).map((i) => ({
    field: (i.path.join('.') || '(body)').slice(0, 128),
    reason: i.message.slice(0, 200),
  }));
}

/** Parses with a zod schema, turning failures into a 400 INVALID_REQUEST with field details. */
export function parseOr400<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError('INVALID_REQUEST', 'The request does not match the expected shape.', { details: zodDetails(r.error) });
  return r.data;
}

export function sendError(reply: FastifyReply, req: FastifyRequest, err: ApiError): FastifyReply {
  const body: ApiErrorBody = {
    requestId: req.id,
    error: {
      code: err.code,
      message: err.message,
      retryable: err.extra.retryable ?? (err.code === 'RATE_LIMITED' || err.code === 'UPSTREAM_UNAVAILABLE'),
      ...(err.extra.currentViewRevision !== undefined ? { currentViewRevision: err.extra.currentViewRevision } : {}),
      ...(err.extra.details ? { details: err.extra.details } : {}),
    },
  };
  if (err.extra.retryAfterSeconds) reply.header('Retry-After', String(err.extra.retryAfterSeconds));
  return reply.code(err.status).send(body);
}
