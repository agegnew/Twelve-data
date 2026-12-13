# Deployment and recovery runbook

**Status:** deployment design. No hosted application, image, domain, migration run or recovery drill exists merely because this pack contains the instructions.

## 1. Deployment shape

Use one long-running Node service with a persistent local volume. It serves the built React assets, `/api/v1` routes, `/api/v1/stream`, `/healthz`, and `/readyz`. Put TLS termination at the hosting platform or a familiar reverse proxy such as Caddy/Nginx. Fastify's [official recommendations](https://fastify.dev/docs/latest/Guides/Recommendations/) describe using a reverse proxy for concerns such as TLS and deployment routing.

| Resource | Decision |
|---|---|
| Runtime | Exact tested Node 24 Debian-based image |
| Process count | One application instance initially |
| Browser origin | One configured HTTPS origin |
| Upstream feed | Server-owned persistent connection and subscription manager |
| Storage | SQLite on local persistent disk/volume, not a shared network filesystem |
| Public exposure | HTTPS proxy only; database and internal API port stay private where applicable |
| Secrets | Server secret configuration; never compiled into web assets |

Build native dependencies such as better-sqlite3 inside the target Linux image. Do not copy a developer's Windows `node_modules` into it. Pin the image/package versions used in the working release.

## 2. Configuration and initialization

Use the names in [Setup](SETUP.md) and [the environment template](../../.env.example). Set `TRACE_HOST=0.0.0.0` inside the container; set `TRACE_DATABASE_PATH` to the mounted directory. Production `TRACE_PUBLIC_ORIGIN` must match the browser's actual HTTPS origin. Configure proxy upgrade support and suitable idle/heartbeat behavior for `/api/v1/stream`.

Startup validates configuration, opens the database, applies the intended migrations, initializes services and exposes readiness. Liveness indicates that the process can respond; readiness indicates required local initialization. A closed market or a temporarily reconnecting provider is a separately reported data condition, not by itself a reason for restart loops.

Trust forwarded headers only from the known proxy path. Otherwise client-controlled forwarding fields can undermine origin, protocol or rate-limit decisions. Keep operational checks free of provider keys and private snapshot contents.

## 3. First release procedure

1. Implement and verify the build/migration/start scripts from the setup contract.
2. Run the relevant core checks on the intended commit; record failures and accepted limitations.
3. Build the production image from the committed lockfile.
4. Provision the persistent directory and server secrets; confirm the runtime can write the intended database path.
5. Apply migrations once with exclusive deployment ownership. Do not run competing migration processes.
6. Start the app behind HTTPS and check health/readiness.
7. In a browser, establish a session, load history, establish a WebSocket, capture a snapshot, evaluate a rule and invoke a real agent tool.
8. Open a second isolated session and verify separation.
9. Restart once and check a saved snapshot; then complete a supported backup/restore rehearsal in an isolated location.
10. Record the deployed commit/image, verified origin and rollback reference in actual release notes.

The published URL, uptime and test results belong in the application README only after observed verification.

## 4. Backup

Implement the planned `db:backup` operation using a supported database backup API. better-sqlite3 exposes an awaited `backup(destination)` operation that produces a regular SQLite database file; its [API documentation](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#backupdestination-options---promise) explains completion and concurrent-write behavior. Use a bounded backup task and verify its completion before reporting success.

Do not copy only an actively changing main `.db` file and assume it includes WAL state. Do not delete or detach WAL files from an active database. Prefer the supported backup output; preserve the application database directory intact during incident investigation.

Store the backup outside the container's disposable filesystem, protect it like private investigation data, and record backup time, schema version and engine compatibility. Check file readability and a small set of known snapshot IDs in a separate connection/location.

## 5. Restore and rollback

1. Stop writes and the application; retain the current database directory for recovery.
2. Restore a verified backup into a new clean database location.
3. Check database integrity and expected schema version before use.
4. Start a compatible app version against that location.
5. Confirm a known snapshot, its evidence, session/share behavior, and live resubscription.
6. Resume service only after the verification passes.

An application rollback is safe only if the older version understands the current schema. Prefer additive migrations during the short event. If compatibility is uncertain, restore the matching backup as an explicit controlled recovery action rather than silently downgrading against newer data.

## 6. Shutdown and incidents

On termination, stop accepting new mutating work, bound the drain time, close subscriptions/clients, finish or abort pending captures explicitly, and close database connections. Do not promise that a request succeeded before its durable save completed.

For an upstream outage, retain existing evidence with freshness labels and retry within bounded policy. A recorded fallback must be visibly labelled. For a local failure, follow [Troubleshooting](TROUBLESHOOTING.md) and restore the known-good release; the protected submission buffer exists for this work.
