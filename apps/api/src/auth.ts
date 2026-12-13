import type { FastifyRequest } from 'fastify';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { ApiError, notFound } from './errors.ts';
import { newId, newSecret, nowIso, sha256Hex } from './ids.ts';

export const SESSION_COOKIE = 'trace_session';
const SESSION_DAYS = 7;

/** Share tokens carry a fixed prefix so they are recognisable (secret scanners, logs) and never confused with other Bearer credentials. */
export const SHARE_TOKEN_PREFIX = 'tsh_';

/** A valid, unexpired, unrevoked read-only share capability for one frozen snapshot. */
export interface ShareGrant {
  shareId: string;
  ownerSessionId: string;
  snapshotId: string;
  expiresAt: string;
}

export interface SessionContext {
  sessionId: string;
  /** Set when the caller authenticated with a read-only share token; sessionId is then the sharer's session. */
  share?: ShareGrant;
}

/** What a share-readable route's path parameter refers to. */
export type ShareReference = { kind: 'snapshot' | 'evidence' | 'evaluation'; id: string };

/**
 * GET routes a share token may read, keyed by Fastify route pattern. Everything else ignores the token (cookie rules
 * apply), so a share can never reach investigations, other snapshots or any mutation.
 */
const SHARE_READ_ROUTES: Record<string, { kind: ShareReference['kind']; param: string }> = {
  '/api/v1/snapshots/:snapshotId': { kind: 'snapshot', param: 'snapshotId' },
  '/api/v1/snapshots/:snapshotId/describe': { kind: 'snapshot', param: 'snapshotId' },
  '/api/v1/evaluations/:evaluationId': { kind: 'evaluation', param: 'evaluationId' },
  '/api/v1/evaluations/:evaluationId/outcomes': { kind: 'evaluation', param: 'evaluationId' },
  '/api/v1/evidence/:evidenceId': { kind: 'evidence', param: 'evidenceId' },
};

function bearerToken(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer[ ]+(\S+)[ ]*$/i.exec(h);
  return m?.[1] ?? null;
}

/** Keys a RateLimiter tracks before it evicts expired windows (and then, if still needed, the oldest ones). */
export const RATE_LIMITER_MAX_KEYS = 50_000;

/**
 * Simple fixed-window counter per key, bounded in size. A take may count several units (e.g. bytes). Keys are held in
 * the order their current window started (a key that starts a new window moves to the back), so the oldest windows
 * are always at the front.
 */
export class RateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  constructor(
    readonly limit: number,
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys: number = RATE_LIMITER_MAX_KEYS,
  ) {}
  take(key: string, units = 1): boolean {
    const now = this.now();
    const h = this.hits.get(key);
    if (!h || now - h.windowStart >= this.windowMs) {
      if (h) this.hits.delete(key); // re-inserted below, behind every window that started earlier
      else if (this.hits.size >= this.maxKeys) this.evict(now);
      this.hits.set(key, { windowStart: now, count: units });
      return units <= this.limit;
    }
    h.count += units;
    return h.count <= this.limit;
  }
  /** True when take(key, units) would succeed now. Consumes nothing. */
  peek(key: string, units = 1): boolean {
    const h = this.hits.get(key);
    if (!h || this.now() - h.windowStart >= this.windowMs) return units <= this.limit;
    return h.count + units <= this.limit;
  }
  /** Gives back units taken in the key's current window (never below zero; nothing once that window has ended). */
  refund(key: string, units = 1): void {
    const h = this.hits.get(key);
    if (h && this.now() - h.windowStart < this.windowMs) h.count = Math.max(0, h.count - units);
  }
  /** Whole seconds until key's current window ends (at least 1). */
  retryAfterSeconds(key: string): number {
    const h = this.hits.get(key);
    if (!h) return 1;
    return Math.max(1, Math.ceil((h.windowStart + this.windowMs - this.now()) / 1000));
  }
  /** Number of keys held (tests and diagnostics). */
  size(): number {
    return this.hits.size;
  }

  /**
   * Makes room for a new key. Windows are held oldest first, so the keys whose window has ended (they would start a
   * fresh window anyway) are exactly a run at the front: they are dropped and the walk stops at the first live one,
   * so its cost is the number of keys dropped plus one. Only if every window is still live are the oldest live ones
   * dropped, down to three quarters of the cap, so that happens at most once per quarter-cap of new keys and other
   * keys' counters are never reset wholesale. Each key is dropped at most once, so a take is amortised O(1).
   */
  private evict(now: number): void {
    for (const [k, h] of this.hits) {
      if (now - h.windowStart < this.windowMs) break;
      this.hits.delete(k);
    }
    if (this.hits.size < this.maxKeys) return;
    const target = Math.floor(this.maxKeys * 0.75);
    for (const k of this.hits.keys()) {
      if (this.hits.size <= target) break;
      this.hits.delete(k);
    }
  }
}

/** One budget in a takeAll call: [limiter, key] counts one unit, [limiter, key, units] counts `units`. */
export type BudgetPair = readonly [RateLimiter, string] | readonly [RateLimiter, string, number];

/**
 * Takes from every (limiter, key) pair, but only when all of them allow it, so a refused request spends nothing from
 * the other budgets. Returns the index of the first refusing pair, or -1 when everything was taken.
 */
export function takeAll(pairs: ReadonlyArray<BudgetPair>): number {
  const refused = pairs.findIndex(([limiter, key, units]) => !limiter.peek(key, units ?? 1));
  if (refused >= 0) return refused;
  for (const [limiter, key, units] of pairs) limiter.take(key, units ?? 1);
  return -1;
}

/** Gives back what a successful takeAll(pairs) took (see RateLimiter.refund). */
export function refundAll(pairs: ReadonlyArray<BudgetPair>): void {
  for (const [limiter, key, units] of pairs) limiter.refund(key, units ?? 1);
}

/** Writes that store rows: a frozen snapshot, or a new evaluation with its evidence. */
export type StoredWriteKind = 'snapshot' | 'evaluation';

/**
 * Per-address ceilings on new stored rows (counts per kind) and on the bytes they add. The byte ceilings are fractions
 * of the database size limit (TRACE_MAX_DB_MB): one address may add at most 1/16 of it per hour and 1/8 per day, so
 * no single address can bring the global StorageGuard to its limit quickly. Sessions live 7 days, but a session that
 * still owns a live share link (up to 7 more days) is kept until that link expires, so a steady writer could hold up to
 * 14 days of writes; the StorageGuard remains the hard backstop.
 *
 * Everyone behind one public address (venue Wi-Fi, a NAT) shares these. The bytes are the real bound; the counts only
 * stop floods of tiny rows, so they are set above what the byte budget allows for ordinary captures (a web Run stores
 * one snapshot of about 0.8 MB on the 2,000-bar fixture, 1.9 MB on 5,000 bars, plus one evaluation). With
 * TRACE_MAX_DB_MB=8192 one address may add 512 MiB per hour and 1 GiB per day: several hundred Runs.
 */
export const STORED_WRITE_LIMITS = {
  snapshotsPerHour: 600,
  snapshotsPerDay: 2400,
  evaluationsPerHour: 1200,
  evaluationsPerDay: 4800,
  /** Fraction of the database ceiling one address may add per hour, and its floor in bytes. */
  bytesPerHourShare: 1 / 16,
  minBytesPerHour: 8 * 1024 * 1024,
  bytesPerDayShare: 1 / 8,
  minBytesPerDay: 16 * 1024 * 1024,
} as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export class StoredWriteBudget {
  private readonly counts: Record<StoredWriteKind, Array<{ limiter: RateLimiter; scope: string }>>;
  private readonly bytes: Array<{ limiter: RateLimiter; scope: string }>;

  constructor(maxDatabaseBytes: number, now: () => number = Date.now) {
    const L = STORED_WRITE_LIMITS;
    const limiter = (limit: number, windowMs: number) => new RateLimiter(limit, windowMs, now);
    this.counts = {
      snapshot: [
        { limiter: limiter(L.snapshotsPerHour, HOUR_MS), scope: `${L.snapshotsPerHour} new snapshots per hour` },
        { limiter: limiter(L.snapshotsPerDay, DAY_MS), scope: `${L.snapshotsPerDay} new snapshots per day` },
      ],
      evaluation: [
        { limiter: limiter(L.evaluationsPerHour, HOUR_MS), scope: `${L.evaluationsPerHour} new rule results per hour` },
        { limiter: limiter(L.evaluationsPerDay, DAY_MS), scope: `${L.evaluationsPerDay} new rule results per day` },
      ],
    };
    const perHour = Math.max(L.minBytesPerHour, Math.floor(maxDatabaseBytes * L.bytesPerHourShare));
    const perDay = Math.max(L.minBytesPerDay, Math.floor(maxDatabaseBytes * L.bytesPerDayShare));
    const mb = (b: number) => `${Math.round(b / (1024 * 1024))} MB`;
    this.bytes = [
      { limiter: limiter(perHour, HOUR_MS), scope: `${mb(perHour)} of new saved data per hour` },
      { limiter: limiter(perDay, DAY_MS), scope: `${mb(perDay)} of new saved data per day` },
    ];
  }

  /** The budgets of one `kind` write and the pairs to charge: one unit per count budget, `bytes` per byte budget. */
  private budgets(kind: StoredWriteKind, key: string, bytes: number) {
    const entries = [...this.counts[kind], ...this.bytes];
    const pairs: BudgetPair[] = [...this.counts[kind].map((e) => [e.limiter, key] as const), ...this.bytes.map((e) => [e.limiter, key, Math.max(1, bytes)] as const)];
    return { entries, pairs };
  }

  private refuse(kind: StoredWriteKind, entry: { limiter: RateLimiter; scope: string }, key: string): never {
    // A repeated evaluation returns the stored result without storing anything, so it is never refused here. Every
    // capture stores a new snapshot, so a repeated capture is refused like any other.
    const repeat = kind === 'evaluation' ? ', and repeating an earlier evaluation still works' : '';
    throw new ApiError(
      'RATE_LIMITED',
      `This address may store at most ${entry.scope} on this shared server. Everything already saved stays readable${repeat}.`,
      { retryAfterSeconds: entry.limiter.retryAfterSeconds(key) },
    );
  }

  /** Throws 429 when `key` (an address) could not store one more `kind` now. Counts nothing. */
  check(kind: StoredWriteKind, key: string): void {
    const { entries, pairs } = this.budgets(kind, key, 1);
    const refused = pairs.findIndex(([limiter, k, units]) => !limiter.peek(k, units ?? 1));
    if (refused >= 0) this.refuse(kind, entries[refused]!, key);
  }

  /** Counts one stored `kind` of `bytes` for `key`, all-or-nothing; throws 429 (counting nothing) when a budget is used. */
  take(kind: StoredWriteKind, key: string, bytes: number): void {
    const { entries, pairs } = this.budgets(kind, key, bytes);
    const refused = takeAll(pairs);
    if (refused >= 0) this.refuse(kind, entries[refused]!, key);
  }
}

/**
 * Per-minute read budgets. Share-token reads are counted per share link and per (link, client address), never
 * against the sharer's own session, so whoever holds a link cannot lock its owner out of the app.
 */
export class ReadLimits {
  private readonly session: RateLimiter;
  private readonly share: RateLimiter;
  private readonly shareClient: RateLimiter;
  constructor(perSession: number, perShare: number, perShareClient: number, windowMs = 60_000) {
    this.session = new RateLimiter(perSession, windowMs);
    this.share = new RateLimiter(perShare, windowMs);
    this.shareClient = new RateLimiter(perShareClient, windowMs);
  }
  take(ctx: SessionContext, ip: string): boolean {
    if (!ctx.share) return this.session.take(ctx.sessionId);
    return takeAll([
      [this.shareClient, `${ctx.share.shareId}|${ip}`],
      [this.share, ctx.share.shareId],
    ]) < 0;
  }
}

/**
 * Bounds synchronous engine work on the event loop (the one thread that also serves the live stream). Engine calls
 * never overlap, so "concurrency" is bounded as a duty cycle: a leaky bucket that drains `budgetMs` of engine time per
 * `windowMs` of wall time and admits new work while it holds less than `budgetMs`. The bucket keeps draining while
 * work runs, so from empty it admits about budgetMs / (1 − budgetMs/windowMs) of back-to-back work (2 × budgetMs at
 * the default half duty) before the first refusal; over time engine work gets budgetMs/windowMs of the wall clock.
 * While it is full, new heavy work is refused with 429 and a Retry-After; work that is already running is never
 * interrupted. Cached answers bypass the gate.
 */
export class EngineGate {
  private level = 0;
  private last: number;
  private refusedCount = 0;
  constructor(
    readonly budgetMs: number,
    readonly windowMs: number,
    private readonly clock: () => number = () => performance.now(),
  ) {
    this.last = clock();
  }

  private drain(): void {
    const t = this.clock();
    this.level = Math.max(0, this.level - (t - this.last) * (this.budgetMs / this.windowMs));
    this.last = t;
  }

  /** Throws 429 RATE_LIMITED while the bucket is full. */
  admit(): void {
    this.drain();
    if (this.level < this.budgetMs) return;
    this.refusedCount++;
    const waitMs = (this.level - this.budgetMs) / (this.budgetMs / this.windowMs) + 1;
    const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
    throw new ApiError('RATE_LIMITED', `The engine is busy with other requests; retry in ${retryAfterSeconds} s.`, { retryAfterSeconds });
  }

  charge(ms: number): void {
    this.drain();
    if (Number.isFinite(ms) && ms > 0) this.level += ms;
  }

  /** Admits, runs `fn` and charges the time it took (also when it throws). */
  run<T>(fn: () => T): T {
    this.admit();
    const t0 = this.clock();
    try {
      return fn();
    } finally {
      this.charge(this.clock() - t0);
    }
  }

  stats(): { levelMs: number; budgetMs: number; refused: number } {
    this.drain();
    return { levelMs: this.level, budgetMs: this.budgetMs, refused: this.refusedCount };
  }
}

/**
 * Default gate: about 1 s of back-to-back engine work from idle (a 500 ms bucket that drains while the work runs),
 * then at most half of every second, leaving the rest to the stream.
 */
export function defaultEngineGate(): EngineGate {
  return new EngineGate(500, 1000);
}

export class SessionService {
  private readonly lookup;
  private readonly insert;
  private readonly shareLookup;
  private readonly evidenceSnapshot;
  private readonly evaluationScope;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
  ) {
    this.lookup = db.prepare(
      'SELECT id, csrf_hash, expires_at, revoked_at FROM sessions WHERE token_hash = ?',
    );
    this.insert = db.prepare(
      'INSERT INTO sessions (id, token_hash, csrf_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    );
    this.shareLookup = db.prepare(
      'SELECT id, owner_session_id, target_kind, snapshot_id, expires_at, revoked_at FROM share_capabilities WHERE token_hash = ?',
    );
    this.evidenceSnapshot = db.prepare('SELECT snapshot_id FROM evidence WHERE id = ? AND owner_session_id = ?');
    // An evaluation is inside a snapshot share only if its primary input and every other input is that snapshot.
    this.evaluationScope = db.prepare(
      'SELECT e.primary_snapshot_id AS primary_id, (SELECT COUNT(*) FROM evaluation_inputs i WHERE i.evaluation_id = e.id AND i.snapshot_id <> e.primary_snapshot_id) AS other_inputs FROM evaluations e WHERE e.id = ? AND e.owner_session_id = ?',
    );
  }

  /** Creates an anonymous session. Only hashes of the cookie token and CSRF token are stored. */
  create(): { sessionId: string; token: string; csrfToken: string; expiresAt: string } {
    const sessionId = newId('ses');
    const token = newSecret();
    const csrfToken = newSecret();
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
    this.insert.run(sessionId, sha256Hex(token), sha256Hex(csrfToken), nowIso(), expiresAt);
    return { sessionId, token, csrfToken, expiresAt };
  }

  /** Resolves the session from the HttpOnly cookie. Never accepts a session ID supplied by the client or a model. */
  resolve(req: FastifyRequest): (SessionContext & { csrfHash: string }) | null {
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token || token.length > 128) return null;
    const row = this.lookup.get(sha256Hex(token)) as { id: string; csrf_hash: string; expires_at: string; revoked_at: string | null } | undefined;
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now()) return null;
    return { sessionId: row.id, csrfHash: row.csrf_hash };
  }

  /**
   * Resolves a read-only share capability from `Authorization: Bearer tsh_…`. Returns null when no share token is
   * presented; throws 401 when one is presented but is unknown, expired or revoked (never falls back to the cookie).
   */
  resolveShare(req: FastifyRequest): ShareGrant | null {
    const token = bearerToken(req);
    if (!token || !token.startsWith(SHARE_TOKEN_PREFIX)) return null;
    const invalid = new ApiError('AUTH_REQUIRED', 'This share link is invalid, expired or revoked.');
    if (token.length > 128) throw invalid;
    const row = this.shareLookup.get(sha256Hex(token)) as
      | { id: string; owner_session_id: string; target_kind: string; snapshot_id: string | null; expires_at: string; revoked_at: string | null }
      | undefined;
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now()) throw invalid;
    if (row.target_kind !== 'snapshot' || !row.snapshot_id) throw invalid;
    return { shareId: row.id, ownerSessionId: row.owner_session_id, snapshotId: row.snapshot_id, expiresAt: row.expires_at };
  }

  /** True when the referenced object is the shared snapshot or is derived only from it. Ownership is checked too. */
  shareAllows(grant: ShareGrant, ref: ShareReference): boolean {
    if (ref.kind === 'snapshot') return ref.id === grant.snapshotId;
    if (ref.kind === 'evidence') {
      const row = this.evidenceSnapshot.get(ref.id, grant.ownerSessionId) as { snapshot_id: string } | undefined;
      return row?.snapshot_id === grant.snapshotId;
    }
    const row = this.evaluationScope.get(ref.id, grant.ownerSessionId) as { primary_id: string; other_inputs: number } | undefined;
    return row !== undefined && row.primary_id === grant.snapshotId && row.other_inputs === 0;
  }

  originAllowed(req: FastifyRequest): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // Non-browser clients send no Origin; the CSRF token still protects cookie mutations.
    return this.config.allowedOrigins.has(origin);
  }

  /**
   * Read access: valid session cookie, or, on the share-readable GET routes only, a share token whose snapshot covers
   * the requested object (other objects are a non-disclosing 404). A presented share token is the only credential
   * considered on those routes.
   */
  requireRead(req: FastifyRequest): SessionContext {
    const shareRoute = req.method === 'GET' || req.method === 'HEAD' ? SHARE_READ_ROUTES[req.routeOptions?.url ?? ''] : undefined;
    if (shareRoute) {
      const grant = this.resolveShare(req);
      if (grant) {
        const id = (req.params as Record<string, unknown> | undefined)?.[shareRoute.param];
        if (typeof id !== 'string' || !this.shareAllows(grant, { kind: shareRoute.kind, id })) throw notFound();
        return { sessionId: grant.ownerSessionId, share: grant };
      }
    }
    const s = this.resolve(req);
    if (!s) throw new ApiError('AUTH_REQUIRED', 'Start a session first (POST /api/v1/session).');
    return { sessionId: s.sessionId };
  }

  /** Mutations: valid session cookie, allowed Origin, and the CSRF token issued with the session. */
  requireWrite(req: FastifyRequest): SessionContext {
    if (!this.originAllowed(req)) throw new ApiError('OPERATION_FORBIDDEN', 'Request origin is not allowed.');
    const s = this.resolve(req);
    if (!s) throw new ApiError('AUTH_REQUIRED', 'Start a session first (POST /api/v1/session).');
    const csrf = req.headers['x-csrf-token'];
    if (typeof csrf !== 'string' || csrf.length > 128 || sha256Hex(csrf) !== s.csrfHash) {
      throw new ApiError('OPERATION_FORBIDDEN', 'Missing or invalid X-CSRF-Token header.');
    }
    return { sessionId: s.sessionId };
  }
}
