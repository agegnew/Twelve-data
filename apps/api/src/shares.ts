// Read-only share links for a frozen snapshot (S6). The link is <origin>/s#<token>: the fragment never reaches
// servers or referrers. Only sha256(token) is stored; the token is a Bearer credential for GET reads of that one
// snapshot, its evaluations and evidence (enforced in auth.ts), and for the MCP read tools.
import { Id, type SeriesIdentity } from '@trace/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { publicOriginFor } from './agentDocs.ts';
import { RateLimiter, ReadLimits, SHARE_TOKEN_PREFIX } from './auth.ts';
import { ApiError, notFound, parseOr400 } from './errors.ts';
import { newSecret, nowIso, sha256Hex } from './ids.ts';
import type { Services } from './routes.ts';

export const SHARE_MIN_SECONDS = 60;
export const SHARE_MAX_SECONDS = 604_800;
export const SHARE_DEFAULT_SECONDS = 86_400;
const MAX_ACTIVE_SHARES_PER_SESSION = 100;
const CREATE_ROUTE = '/api/v1/investigations/:investigationId/shares';

const Expiry = z.number().int().min(SHARE_MIN_SECONDS).max(SHARE_MAX_SECONDS).default(SHARE_DEFAULT_SECONDS);
const Revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

// Accepts the brief's flat form and the docs pack's ShareCreateRequest ({target: {kind, snapshotId}}). A snapshot is
// immutable, so expectedViewRevision has nothing to guard here and is accepted only for contract compatibility.
const CreateShareRequest = z.union([
  z.strictObject({ target: z.literal('snapshot'), snapshotId: Id, expiresInSeconds: Expiry, expectedViewRevision: Revision.optional() }),
  z.strictObject({ target: z.strictObject({ kind: z.literal('snapshot'), snapshotId: Id }), expiresInSeconds: Expiry, expectedViewRevision: Revision.optional() }),
]);

export interface ShareCreateResponse {
  requestId: string;
  shareId: string;
  /** Shown once; only its hash is stored. */
  token: string;
  url: string;
  shareUrl: string;
  target: { kind: 'snapshot'; snapshotId: string };
  expiresAt: string;
}

export interface ShareResolveResponse {
  requestId: string;
  shareId: string;
  snapshotId: string;
  investigationTitle: string | null;
  expiresAt: string;
  capturedAt: string;
  cutoffAt: string | null;
  dataRevision: string;
  contentHash: string;
  barCount: number;
  engineVersion: string;
  series: SeriesIdentity;
  readOnly: true;
}

function newShareId(): string {
  return `shr_${randomBytes(10).toString('hex')}`;
}

function targetKind(body: unknown): unknown {
  const t = (body as { target?: unknown } | null)?.target;
  return typeof t === 'object' && t !== null ? (t as { kind?: unknown }).kind : t;
}

export function registerShareRoutes(app: FastifyInstance, s: Services): void {
  const createLimiter = new RateLimiter(30, 60_000);
  // Per link and per (link, address): one holder can neither lock out other holders of the link nor its owner.
  const resolveLimits = new ReadLimits(120, 600, 120);

  const create = async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = s.sessions.requireWrite(req);
    if (!createLimiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Too many share links; slow down.', { retryAfterSeconds: 60 });
    const { investigationId } = parseOr400(z.object({ investigationId: Id }), req.params);
    const kind = targetKind(req.body);
    if (kind === 'investigation_version' || kind === 'briefing_version') {
      throw new ApiError('FEATURE_NOT_ENABLED', 'Only snapshot shares are enabled; investigation and briefing shares are planned.');
    }
    const body = parseOr400(CreateShareRequest, req.body);
    const snapshotId = typeof body.target === 'string' ? (body as { snapshotId: string }).snapshotId : body.target.snapshotId;

    const investigation = s.investigations.get(ctx.sessionId, investigationId); // owner check (non-disclosing 404)
    const snap = s.db.prepare('SELECT investigation_id FROM snapshots WHERE id = ? AND owner_session_id = ?').get(snapshotId, ctx.sessionId) as
      | { investigation_id: string }
      | undefined;
    if (!snap || snap.investigation_id !== investigationId) throw notFound('Snapshot');

    const now = Date.now();
    const active = s.db
      .prepare('SELECT COUNT(*) AS n FROM share_capabilities WHERE owner_session_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(ctx.sessionId, new Date(now).toISOString()) as { n: number };
    if (active.n >= MAX_ACTIVE_SHARES_PER_SESSION) throw new ApiError('RATE_LIMITED', `At most ${MAX_ACTIVE_SHARES_PER_SESSION} active share links per session; revoke some first.`);

    const title = investigation.title.slice(0, 100);
    const shareId = newShareId();
    const token = `${SHARE_TOKEN_PREFIX}${newSecret()}`;
    const expiresAt = new Date(now + body.expiresInSeconds * 1000).toISOString();
    // The investigation title is pinned at share time; the investigation itself is not readable through the share.
    const references = { snapshotId, investigationTitle: title };
    s.db
      .prepare(
        "INSERT INTO share_capabilities (id, owner_session_id, token_hash, target_kind, snapshot_id, allowed_references_json, created_at, expires_at) VALUES (?, ?, ?, 'snapshot', ?, ?, ?, ?)",
      )
      .run(shareId, ctx.sessionId, sha256Hex(token), snapshotId, JSON.stringify(references), nowIso(), expiresAt);

    const origin = req.headers.origin && s.config.allowedOrigins.has(req.headers.origin) ? req.headers.origin : publicOriginFor(req, s.config);
    const url = `${origin}/s#${token}`;
    const res: ShareCreateResponse = { requestId: req.id, shareId, token, url, shareUrl: url, target: { kind: 'snapshot', snapshotId }, expiresAt };
    return reply.code(201).header('Cache-Control', 'no-store').send(res);
  };

  app.post(CREATE_ROUTE, create);

  app.delete('/api/v1/shares/:shareId', async (req, reply) => {
    const ctx = s.sessions.requireWrite(req);
    const { shareId } = parseOr400(z.object({ shareId: Id }), req.params);
    const row = s.db.prepare('SELECT revoked_at FROM share_capabilities WHERE id = ? AND owner_session_id = ?').get(shareId, ctx.sessionId) as
      | { revoked_at: string | null }
      | undefined;
    if (!row) throw notFound('Share');
    if (!row.revoked_at) s.db.prepare('UPDATE share_capabilities SET revoked_at = ? WHERE id = ? AND owner_session_id = ? AND revoked_at IS NULL').run(nowIso(), shareId, ctx.sessionId);
    return reply.code(204).send();
  });

  app.get('/api/v1/shares/resolve', async (req, reply) => {
    const grant = s.sessions.resolveShare(req);
    if (!grant) throw new ApiError('AUTH_REQUIRED', 'Send the share token as "Authorization: Bearer tsh_…".');
    if (!resolveLimits.take({ sessionId: grant.ownerSessionId, share: grant }, req.ip)) throw new ApiError('RATE_LIMITED', 'Too many requests; slow down.', { retryAfterSeconds: 30 });
    const { snapshot } = s.snapshots.load(grant.ownerSessionId, grant.snapshotId);
    const refs = s.db.prepare('SELECT allowed_references_json FROM share_capabilities WHERE id = ?').get(grant.shareId) as { allowed_references_json: string } | undefined;
    const title = refs ? ((JSON.parse(refs.allowed_references_json) as { investigationTitle?: unknown }).investigationTitle ?? null) : null;
    const res: ShareResolveResponse = {
      requestId: req.id,
      shareId: grant.shareId,
      snapshotId: snapshot.id,
      investigationTitle: typeof title === 'string' && title ? title : null,
      expiresAt: grant.expiresAt,
      capturedAt: snapshot.capturedAt,
      cutoffAt: snapshot.cutoffAt,
      dataRevision: snapshot.dataRevision,
      contentHash: snapshot.contentHash,
      barCount: snapshot.barCount,
      engineVersion: snapshot.engineVersion,
      series: snapshot.series,
      readOnly: true,
    };
    return reply.header('Cache-Control', 'private, no-store').send(res);
  });
}
