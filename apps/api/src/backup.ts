import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadConfig } from './config.ts';

// Consistent online backup through SQLite's backup API (includes WAL state), then a readability check.
const config = loadConfig();
const dest = resolve(process.argv[2] ?? join(dirname(resolve(config.databasePath)), 'backups', `trace-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`));
mkdirSync(dirname(dest), { recursive: true });
const db = new Database(config.databasePath, { readonly: true });
await db.backup(dest);
db.close();
const check = new Database(dest, { readonly: true });
const integrity = check.pragma('integrity_check', { simple: true });
const snapshots = (check.prepare('SELECT COUNT(*) AS n FROM snapshots').get() as { n: number }).n;
check.close();
console.log(JSON.stringify({ backup: dest, integrity, snapshots }));
if (integrity !== 'ok') process.exit(1);
