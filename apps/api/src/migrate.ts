import { loadConfig } from './config.ts';
import { currentSchemaVersion, LATEST_SCHEMA_VERSION, migrate, openDatabase } from './db.ts';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const before = currentSchemaVersion(db);
const applied = migrate(db);
const fk = db.pragma('foreign_key_check') as unknown[];
db.close();
console.log(JSON.stringify({ database: config.databasePath, before, after: LATEST_SCHEMA_VERSION, applied, foreignKeyViolations: fk.length }));
if (fk.length) process.exit(1);
