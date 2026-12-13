import { openDatabase, type Db } from '../db.ts';
import type { CreditStore } from './creditGovernor.ts';

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

const PROVIDER = 'twelve_data';
const KEEP_DAYS = 14;

/**
 * The credit governor's spend per UTC day in SQLite (table provider_credit_days, migration 3), so a restart or a
 * redeploy does not forget what the key already used today. Writes are tiny upserts that only ever raise the count.
 * Every failure is logged once and swallowed: losing this record must never stop the market feed.
 *
 * Recovery: a provider "credits for the day are used up" block (blocked_until) is kept until UTC midnight, even across
 * restarts. If it was recorded in error, an operator can clear today's row and restart the server:
 *   DELETE FROM provider_credit_days WHERE provider = 'twelve_data' AND utc_day = '<today, YYYY-MM-DD>';
 */
export class SqliteCreditStore implements CreditStore {
  private readonly loadStmt;
  private readonly saveStmt;
  private warned = false;

  constructor(
    db: Db,
    private readonly log: Log,
    private readonly now: () => number = Date.now,
  ) {
    this.loadStmt = db.prepare('SELECT used, blocked_until FROM provider_credit_days WHERE provider = ? AND utc_day = ?');
    this.saveStmt = db.prepare(
      `INSERT INTO provider_credit_days (provider, utc_day, used, blocked_until, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider, utc_day) DO UPDATE SET
         used = MAX(provider_credit_days.used, excluded.used),
         blocked_until = COALESCE(excluded.blocked_until, provider_credit_days.blocked_until),
         updated_at = excluded.updated_at`,
    );
    try {
      const cutoff = new Date(this.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
      db.prepare('DELETE FROM provider_credit_days WHERE utc_day < ?').run(cutoff);
    } catch (err) {
      this.fail(err);
    }
  }

  load(utcDay: string): { used: number; blockedUntilMs: number } | null {
    try {
      const row = this.loadStmt.get(PROVIDER, utcDay) as { used: number; blocked_until: string | null } | undefined;
      if (!row) return null;
      const blocked = row.blocked_until ? Date.parse(row.blocked_until) : 0;
      return { used: row.used, blockedUntilMs: Number.isFinite(blocked) ? blocked : 0 };
    } catch (err) {
      this.fail(err);
      return null;
    }
  }

  save(utcDay: string, used: number, blockedUntilMs: number): void {
    try {
      this.saveStmt.run(PROVIDER, utcDay, Math.max(0, Math.floor(used)), blockedUntilMs > 0 ? new Date(blockedUntilMs).toISOString() : null, new Date(this.now()).toISOString());
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    if (this.warned) return;
    this.warned = true;
    this.log.warn({ err: (err as Error)?.message }, 'twelve data credit record unavailable; the day budget is kept in memory only');
  }
}

/**
 * Opens a store on its own connection to the server's database file (WAL allows several connections), for callers
 * that were not handed the application's connection. Null for an in-memory database, or when the table is missing
 * (migrations not applied); the governor then counts in memory only.
 */
export function openCreditStore(databasePath: string, log: Log, now: () => number = Date.now): { store: CreditStore; close(): void } | null {
  if (!databasePath || databasePath === ':memory:') return null;
  let db: Db | null = null;
  try {
    db = openDatabase(databasePath);
    // A second writer to the same file: never wait long for the application's write lock (a missed record is
    // logged and the count stays correct in memory).
    db.pragma('busy_timeout = 250');
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_credit_days'").get();
    if (!exists) {
      db.close();
      log.warn({}, 'twelve data credit record table missing (run migrations); the day budget is kept in memory only');
      return null;
    }
    const conn = db;
    return { store: new SqliteCreditStore(conn, log, now), close: () => conn.close() };
  } catch (err) {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
    log.warn({ err: (err as Error)?.message }, 'twelve data credit record unavailable; the day budget is kept in memory only');
    return null;
  }
}
