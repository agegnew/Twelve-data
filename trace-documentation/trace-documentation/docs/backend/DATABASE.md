# Persistence design

**Status:** implemented. `apps/api/src/migrations.ts` applies migration 1, which is identical to [schema.sql](../../specs/schema.sql)'s first part, and migration 2 (AI analyst tables, 12 December 2026), which is appended at the end of that file. `npm run db:migrate` applies pending migrations, and the server migrates on start.

## 1. Scope

Persist bounded investigations and reproducible evidence. Keep the active live event buffer in memory in the first version. A durable tick/observation warehouse is unnecessary for the initial entry; true recorded replay is a later capability with explicit storage and retention work.

Use better-sqlite3, prepared statements, short transactions, foreign keys and WAL on persistent local disk. Large synchronous queries can block Node's event loop, so bound operations and move measured heavy work to a worker if needed. [better-sqlite3](https://github.com/WiseLibs/better-sqlite3), [SQLite WAL](https://www.sqlite.org/wal.html).

## 2. Tables and relationships

| Table | Purpose |
|---|---|
| `schema_migrations` | Applied migration version/time |
| `sessions` | Hashed opaque session and CSRF credentials, expiry/revocation |
| `investigations` | Mutable current head: title, viewRevision, typed document |
| `investigation_versions` | Immutable accepted document history |
| `snapshots` | Frozen source/data/context payload at one version |
| `evaluations` | Canonical request/result at a snapshot/engine version, including next-close assumptions and results |
| `evaluation_inputs` | All snapshots used by an evaluation, including comparison inputs |
| `evidence` | Retrievable exact operands and input references |
| `proposals` | Proposed document and optional applied version |
| `briefing_versions` | Immutable scene documents and fact references |
| `share_capabilities` | Hashed read token bound to exactly one immutable target/version (only `snapshot` targets are issued today) |
| `agent_credentials` | Hashed scoped client credentials and allowed resources (table exists; not used by the code) |
| `ai_settings` | Migration 2: the session's chosen provider, model and key source (`own` or `server`) |
| `ai_keys` | Migration 2: the session's own provider keys, AES-256-GCM ciphertext with 12-byte IV and 16-byte tag, plus a readable `key_hint` of at most 16 characters |
| `agent_turns` | Migration 2: each agent turn's full response JSON, for restoring a conversation; no key or prompt |

`proposals` and `briefing_versions` exist for planned features and stay empty. Every migration-2 row cascades with its owning session.

Composite foreign keys preserve owner/session consistency across related records. They supplement application authorization; they do not validate every JSON reference or replace route checks. JSON columns must be syntactically valid and are also validated against application schemas before insertion.

Saved scenario selection is `scenarioEvaluationId` in an investigation document, pointing to an immutable `next_close` evaluation. There is no standalone scenario table. Application validation checks this JSON reference's existence, owner/capability, operation, baseline snapshot and series; SQL cannot enforce those semantic constraints inside the typed JSON document. Baseline, assumed price and results are read from the evaluation.

## 3. Versioning and transactions

Creating an investigation inserts its current head and version 0 in one transaction. A view edit checks owner and expectedViewRevision, increments the head, and appends the matching immutable version atomically. Use an affected-row check; zero rows after a conditional update is a conflict, not a silent success.

Undo appends another version containing restored settings. It never rewinds the concurrency counter. A proposal is applied only to the authorized investigation at the expected current revision, and records the resulting applied version.

Snapshot capture freezes the in-memory values before persistence and inserts a payload with content hash, data revision, engine version and context. The schema prevents UPDATE of snapshots and immutable versions/evaluations/evidence. It permits controlled deletion during expiry/retention cleanup; immutable means unchanged while retained, not stored forever.

## 4. Evaluation cache identity

The cache key includes primary and related snapshot identities, canonical operation and all parameters, scope, coverage policy, and engine version. A provider correction changes the live revision but does not mutate a cached frozen result. New requested data requires a new snapshot/result.

Do not use query text alone as the cache key. Two requests saying “above 3%” may refer to different instruments, intervals, windows, policies or historical captures.

## 5. Sharing

The default grant targets a snapshot, investigation viewRevision, or briefing documentVersion. The SQL check requires exactly the fields appropriate to that target kind. `allowed_references_json` freezes the accessible referenced objects at grant creation. Resolve and authorize every reference before granting access.

A later edit to the investigation head does not change an existing share. Live collaboration/sharing is a different future feature. Tokens are random, high-entropy credentials; store hashes, never plaintext credentials or upstream keys in this database.

## 6. Retention and backups

Set bounded per-session snapshot/evaluation/document counts and record deletion policy during implementation. Expiring a session or deleting a parent can cascade to its owned records. Evaluations referenced by retained scenario views, supported Undo history or active shares must stay available with their baseline snapshots and evidence. Check these JSON references before cleanup; do not delete them while the UI promises a reloadable view or valid link.

Back up using SQLite's supported backup mechanism or a verified quiescent/checkpoint workflow. Copying only the live main database file can omit WAL state. Restore into a separate location and verify migrations, foreign keys, counts, and one known saved snapshot before changing the deployment volume.

## 7. Operations and scale

Configure the path using `TRACE_DATABASE_PATH`; keep DB, WAL and shared-memory files on the same persistent volume. Do not put the WAL database on a network filesystem shared by replicas. A busy timeout bounds lock waiting, but long transactions still need repair.

When replicas become necessary, move shared durable state to a service such as PostgreSQL and define ingestion ownership/fan-out. Preserve immutable snapshot and optimistic-view semantics during that migration.

## 8. Validation boundary

Executing this DDL in an in-memory SQLite connection verifies syntax, table/foreign-key construction, and selected constraints. It does not verify WAL durability, runtime authorization, application transactions, native driver compatibility, performance, or backup/recovery. Those belong to the implementation [test plan](../engineering/TEST_PLAN.md).
