import Database from 'better-sqlite3';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ApiError } from './errors.ts';
import { MIGRATIONS } from './migrations.ts';

export type Db = Database.Database;

/** Default ceiling for the database file plus its WAL (TRACE_MAX_DB_MB overrides it). */
export const DEFAULT_MAX_DB_BYTES = 1024 * 1024 * 1024;

/**
 * Refuses new large rows (snapshots, evaluations and their evidence) once the SQLite file plus its WAL reach a size
 * ceiling, so this service can never fill the disk it shares with other services. Reads are never affected.
 */
export class StorageGuard {
  constructor(
    private readonly db: Db,
    private readonly path: string,
    readonly maxBytes: number,
  ) {}

  /**
   * Bytes used now: the database pages that hold data plus the write-ahead log. Free pages (left by the expired-session
   * purge) are not counted: SQLite reuses them before the file grows, so purged space is writable again and the file
   * on disk stays within the ceiling.
   */
  usedBytes(): number {
    const pages = Number(this.db.pragma('page_count', { simple: true })) - Number(this.db.pragma('freelist_count', { simple: true }));
    const pageSize = Number(this.db.pragma('page_size', { simple: true }));
    let wal = 0;
    if (this.path !== ':memory:' && this.path !== '') {
      try {
        wal = statSync(`${this.path}-wal`).size;
      } catch {
        wal = 0; // No WAL file yet.
      }
    }
    return pages * pageSize + wal;
  }

  /** Throws 422 UNSUPPORTED_OPERATION when the ceiling is reached. `what` names the refused write in the message. */
  assertWritable(what: string): void {
    if (this.usedBytes() < this.maxBytes) return;
    throw new ApiError('UNSUPPORTED_OPERATION', `This server has reached its storage limit, so new ${what} are paused. Everything already saved stays readable.`, { retryable: false });
  }
}

// ------------------------------------------------------------------------------------------------ expired sessions

/** Expired sessions handled per round: their rows are deleted in bounded chunks, then the session rows themselves. */
export const PURGE_BATCH_SESSIONS = 25;
/**
 * Most rows one purge transaction deletes from one table. Every chunk is its own short transaction and the event loop
 * is free between chunks, so purging a session that holds hundreds of MB never stalls requests or the live stream.
 * Snapshots go a few at a time (one holds up to about 1.9 MB); other owned rows are at most tens of KB each.
 */
export const PURGE_CHUNK_ROWS = 200;
export const PURGE_CHUNK_SNAPSHOTS = 8;
export const PURGE_INTERVAL_MS = 3_600_000;
const PURGE_FIRST_DELAY_MS = 60_000;

export interface PurgeLimits {
  /** Sessions per round. */
  sessions: number;
  /** Rows per transaction (snapshots excepted). */
  rows: number;
  /** Snapshots per transaction. */
  snapshots: number;
}
export const PURGE_LIMITS: Readonly<PurgeLimits> = { sessions: PURGE_BATCH_SESSIONS, rows: PURGE_CHUNK_ROWS, snapshots: PURGE_CHUNK_SNAPSHOTS };

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** The session IDs of one round, bound as a JSON array (@ids), so one prepared statement serves any batch size. */
const IDS = 'SELECT value FROM json_each(@ids)';
const SNAPSHOTS_OF = `SELECT s.id FROM snapshots s WHERE s.owner_session_id IN (${IDS})`;
const EVALUATIONS_OF = `SELECT e.id FROM evaluations e WHERE e.primary_snapshot_id IN (${SNAPSHOTS_OF})`;
const INVESTIGATIONS_OF = `SELECT i.id FROM investigations i WHERE i.owner_session_id IN (${IDS})`;

/** Owned tables reached through an index (or by owner key), children first. */
const OWNED_HIERARCHY: ReadonlyArray<{ table: string; where: string; snapshots?: true }> = [
  { table: 'evidence', where: `evaluation_id IN (${EVALUATIONS_OF})` },
  { table: 'evaluation_inputs', where: `evaluation_id IN (${EVALUATIONS_OF})` },
  { table: 'evaluations', where: `primary_snapshot_id IN (${SNAPSHOTS_OF})` },
  { table: 'snapshots', where: `owner_session_id IN (${IDS})`, snapshots: true },
  { table: 'investigation_versions', where: `investigation_id IN (${INVESTIGATIONS_OF})` },
  { table: 'investigations', where: `owner_session_id IN (${IDS})` },
];
const OWNED_HIERARCHY_TABLES = new Set(OWNED_HIERARCHY.map((h) => h.table));

/** Every other table with an owner_session_id column (share links, AI settings and turns, …), quoted for SQL. */
function otherOwnedTables(db: Db): string[] {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
  return tables
    .filter((t) => !OWNED_HIERARCHY_TABLES.has(t.name) && t.name !== 'sessions')
    .filter((t) => (db.pragma(`table_info(${quote(t.name)})`) as Array<{ name: string }>).some((c) => c.name === 'owner_session_id'))
    .map((t) => quote(t.name));
}

/**
 * Runs `fn` in one transaction with foreign-key enforcement off, and restores it before returning. The schema's
 * ON DELETE CASCADE would find children through columns that have no index (evidence.snapshot_id,
 * evaluation_inputs.snapshot_id, share_capabilities.owner_session_id), scanning those whole tables once per deleted
 * row; the purge deletes every owned row explicitly instead, children first. Nothing else runs on this connection
 * meanwhile (it is synchronous), and enforcement is back on before any other work runs between chunks.
 */
function withoutForeignKeys<T>(db: Db, fn: () => T): T {
  const enforced = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  if (enforced) db.pragma('foreign_keys = OFF');
  try {
    return db.transaction(fn)();
  } finally {
    if (enforced) db.pragma('foreign_keys = ON');
  }
}

/**
 * Deletes expired sessions and everything they own (investigations, snapshots, evaluations, evidence, share links,
 * AI settings and turns), one bounded transaction at a time. It pauses (yields the number of sessions removed so far)
 * after every transaction that deleted something, so the caller can let other work run in between; it returns the
 * total. Each round takes up to `limits.sessions` expired sessions and deletes their rows table by table, children
 * first, at most `limits.rows` (or `limits.snapshots`) per transaction, then the session rows.
 *
 * A session is kept while it owns an unrevoked share link that has not expired: a link may be created up to the last
 * moment of its session and live 7 more days, and it must work until its advertised expiresAt. The session and its
 * data go in the first purge after its last link expires. Expired sessions cannot be used, so nothing reads or writes
 * a half-purged session between chunks; an interrupted purge continues in the next run.
 */
export function* purgeExpiredSessionsInChunks(db: Db, now: () => number = Date.now, limits: Readonly<PurgeLimits> = PURGE_LIMITS): Generator<number, number, void> {
  const pick = db.prepare(
    'SELECT id FROM sessions WHERE expires_at <= @now AND id NOT IN (SELECT owner_session_id FROM share_capabilities WHERE revoked_at IS NULL AND expires_at > @now) ORDER BY expires_at LIMIT @limit',
  );
  const steps = [
    // Share links, AI settings and turns, proposals, briefings: children of the tables below, so they go first.
    ...otherOwnedTables(db).map((table) => ({ table, where: `owner_session_id IN (${IDS})`, limit: limits.rows })),
    ...OWNED_HIERARCHY.map((h) => ({ table: quote(h.table), where: h.where, limit: h.snapshots ? limits.snapshots : limits.rows })),
  ].map((s) => ({ stmt: db.prepare(`DELETE FROM ${s.table} WHERE rowid IN (SELECT rowid FROM ${s.table} WHERE ${s.where} LIMIT @limit)`), limit: Math.max(1, s.limit) }));
  const dropSessions = db.prepare(`DELETE FROM sessions WHERE id IN (${IDS})`);
  const batch = Math.max(1, limits.sessions);
  let total = 0;
  for (;;) {
    const at = new Date(now()).toISOString();
    const ids = (pick.all({ now: at, limit: batch }) as Array<{ id: string }>).map((r) => r.id);
    if (ids.length === 0) return total;
    const param = JSON.stringify(ids);
    for (const step of steps) {
      for (;;) {
        const deleted = withoutForeignKeys(db, () => step.stmt.run({ ids: param, limit: step.limit }).changes);
        if (deleted > 0) yield total;
        if (deleted < step.limit) break;
      }
    }
    withoutForeignKeys(db, () => dropSessions.run({ ids: param }));
    total += ids.length;
    if (ids.length < batch) return total;
    yield total;
  }
}

/** Runs a whole purge without pausing (operators and tests); returns the number of sessions removed. */
export function purgeExpiredSessions(db: Db, nowMs: number = Date.now(), limits: Partial<PurgeLimits> = {}): number {
  const steps = purgeExpiredSessionsInChunks(db, () => nowMs, { ...PURGE_LIMITS, ...limits });
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

type PurgeLog = { info?: (o: object, m: string) => void; warn?: (o: object, m: string) => void } | undefined;

/**
 * Purges expired sessions every hour (first run a minute after start), chunk by chunk with the event loop free in
 * between, then truncates the write-ahead log. The timers never keep the process alive. `stop()` ends it before the
 * database closes (a run in progress stops at its next pause); `runNow()` runs one full purge (tests, operators).
 */
export function startSessionPurge(
  db: Db,
  log?: PurgeLog,
  opts: { intervalMs?: number; firstDelayMs?: number; now?: () => number; limits?: Partial<PurgeLimits> } = {},
): { stop(): void; runNow(): Promise<number> } {
  const now = opts.now ?? Date.now;
  const limits = { ...PURGE_LIMITS, ...opts.limits };
  let stopped = false;
  let running: Promise<number> | null = null;
  const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  const purgeAll = async (): Promise<number> => {
    let total = 0;
    const steps = purgeExpiredSessionsInChunks(db, now, limits);
    while (!stopped) {
      const r = steps.next();
      total = r.value;
      if (r.done) break;
      await yieldLoop();
    }
    if (total > 0 && !stopped) {
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // A reader holds the log: it is checkpointed later as usual.
      }
      log?.info?.({ sessions: total }, 'purged expired sessions');
    }
    return total;
  };
  const runNow = (): Promise<number> => {
    if (!running) {
      running = purgeAll()
        .catch((err: unknown) => {
          if (!stopped) log?.warn?.({ err: (err as Error)?.message }, 'expired-session purge failed; retried next hour');
          return 0;
        })
        .finally(() => {
          running = null;
        });
    }
    return running;
  };
  const first = setTimeout(() => void runNow(), opts.firstDelayMs ?? PURGE_FIRST_DELAY_MS);
  const every = setInterval(() => void runNow(), opts.intervalMs ?? PURGE_INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  return {
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
    },
    runNow,
  };
}

/** Opens the single-host SQLite database (WAL, foreign keys, bounded lock wait). */
export function openDatabase(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 1500');
  db.pragma('synchronous = NORMAL');
  return db;
}

export function currentSchemaVersion(db: Db): number {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
  if (!exists) return 0;
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null };
  return row.v ?? 0;
}

/** Applies pending migrations in order, each in its own transaction. Returns the versions applied. */
export function migrate(db: Db): number[] {
  const applied: number[] = [];
  const from = currentSchemaVersion(db);
  for (const m of MIGRATIONS) {
    if (m.version <= from) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(m.version, new Date().toISOString());
    })();
    applied.push(m.version);
  }
  return applied;
}

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
