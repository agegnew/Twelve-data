# Development setup

**Status:** implemented. The application lives beside this pack in the repository root (`apps/web`, `apps/api`, `packages/contracts`, `packages/engine`, one `package-lock.json`). The commands and variables below are taken from the root `package.json` and `apps/api/src/config.ts` as of 12 December 2026.

Start with [README](../../README.md), [stack](../../STACK.md), [architecture](../../ARCHITECTURE.md), and [implementation plan](../../IMPLEMENTATION_PLAN.md). The organizer's code-preparation rule is still open ([OQ-01](../delivery/OPEN_QUESTIONS.md)).

## 1. Prerequisites

Node 24 LTS is the target (the Docker image uses it); local development has also run on Node 22.13. npm, Git and a modern browser are needed. Docker is used for deployment; images are built on the server, never from a Windows-built native binding.

```sh
node --version
npm --version
git --version
```

## 2. Install and run

1. `npm ci` from the repository root (one lockfile for all workspaces).
2. Optional: copy [the environment template](../../.env.example) to an untracked root `.env`. Without it the server starts in fixture mode with development defaults.
3. `npm run dev`: API through tsx on port 3000 and Vite on port 5173, which proxies `/api` and the WebSocket upgrade to the API.
4. Open `http://localhost:5173`. The synthetic `DEMO/USD` series is labelled synthetic everywhere.
5. For Twelve Data, set `TRACE_FEED_MODE=live` (or `fixture,live`) and `TWELVE_DATA_API_KEY`. An empty key falls back to Twelve Data's `demo` key, which serves only some symbols and is refused by the price WebSocket, so the server polls REST every `TRACE_POLL_SECONDS`.
6. To use the AI analyst, open **AI analyst** settings in the app and paste your own provider key, or configure an operator key (section 3).

## 3. Environment contract

Variables are validated with zod on startup; an invalid value stops the server with an `Invalid configuration` message.

| Variable | Default | Use |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `production` or `test` |
| `TRACE_HOST` | `127.0.0.1` | Bind address; `0.0.0.0` inside the container |
| `TRACE_PORT` | `3000` | API port |
| `TRACE_PUBLIC_ORIGIN` | `http://localhost:5173` | Exact browser origin; HTTPS here makes cookies `Secure` |
| `TRACE_EXTRA_ORIGINS` | empty | Comma-separated additional allowed browser origins (for example an SSH tunnel) |
| `TRACE_DATABASE_PATH` | `./data/trace.sqlite` | SQLite file; production points into the persistent volume |
| `TRACE_SESSION_SECRET` | empty | At least 32 characters, required in production. Also derives the key that seals stored AI keys; when shorter, a random per-process key is used and stored AI keys stop opening after a restart |
| `TRACE_FEED_MODE` | `fixture` | `fixture`, `live` or `fixture,live`; independent of the workspace data modes |
| `TRACE_LOG_LEVEL` | `info` | Pino level |
| `TRACE_TRUST_PROXY` | `false` | `true` behind a reverse proxy, so client addresses for rate limits come from it |
| `TRACE_WEB_DIST` | auto | Built web assets to serve; defaults to `apps/web/dist` when present |
| `TRACE_LIVE_SYMBOLS` | `BTC/USD,ETH/USD,EUR/USD,GBP/USD,AAPL,MSFT,SPY` | Curated Twelve Data symbols, the only ones streamed (at most 12) |
| `TRACE_LIVE_INTERVAL` | `1min` | Interval of the default series; must be in `TRACE_INTERVALS` |
| `TRACE_INTERVALS` | `1min,5min,15min,1h,1day` | Intervals offered per curated symbol (from 1min, 5min, 15min, 30min, 45min, 1h, 2h, 4h, 1day) |
| `TRACE_POLL_SECONDS` | `60` | REST polling period when the price WebSocket is unavailable (10–3600) |
| `TRACE_CRYPTO_TRADES` | empty | `binance`: real-time public Binance trades for crypto pairs while the Twelve Data price stream is not carrying them (bars still reconciled from Twelve Data REST) |
| `TRACE_TD_CREDITS_PER_MIN` | `8` | Server-wide Twelve Data credit budget per minute |
| `TRACE_TD_CREDITS_PER_DAY` | `800` | Credit budget per UTC day; `0` means no daily cap |
| `TRACE_FIXTURE_TICK_MS` | `1000` | Synthetic fixture tick period |
| `TRACE_STRESS_TICKS_PER_SEC` | `1000` | Tick rate of the synthetic `DEMO-STRESS/USD` pipeline test while watched; `0` removes the stress series |
| `TWELVE_DATA_API_KEY` | empty | Server-side data credential; empty means Twelve Data's `demo` key |
| `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | empty | Optional operator-shared AI keys, usable by every session without its own key |
| `GEMINI_MODEL`, `ANTHROPIC_MODEL`, `OPENAI_MODEL` | empty | Default model for each shared key; use an ID the account actually lists |
| `TRACE_AI_DEFAULT_PROVIDER` | empty | `gemini`, `anthropic` or `openai`: shared provider shown before a session chooses (else the first configured) |
| `TRACE_AI_TURNS_PER_HOUR` | `60` | Agent turns per session per hour (1–1000) |
| `TRACE_AI_SERVER_CALLS_PER_HOUR` | `300` | Model calls per hour on each operator-shared AI key, all sessions together (`0` refuses all; blank means the default) |
| `TRACE_AI_SERVER_CALLS_PER_IP_PER_HOUR` | `60` | The same, from one client address across its sessions (a turn counts once) |
| `FISH_AUDIO_API_KEY` | empty | Voice mode: answers are spoken by Fish Audio through `GET /api/v1/voice/speech` (server-side key, streamed MP3). Empty: the browser's own voice |
| `FISH_AUDIO_MODEL`, `FISH_AUDIO_VOICE_ID` | `s2.1-pro-free`, Sarah (`933563…406a`) | Fish Audio model header (the free model needs no API credit) and the one voice used for every reply |
| `TRACE_VOICE_PER_IP_PER_HOUR` | `240` | Spoken chunks per hour from one address (also 60 per minute per session); `0` turns server voice off |
| `TRACE_MAX_DB_MB` | `1024` | Ceiling for the SQLite file plus WAL, in MiB. Past it new snapshots and evaluations are refused with 422 `UNSUPPORTED_OPERATION` (not retryable) while reads go on. Per-address write budgets are 1/16 of it per hour and 1/8 per day; production uses `8192` |
| `TRACE_ENABLE_MCP` | `false` | Parsed but not used: `/mcp` is always on, read-only and rate-limited |

Keep provider/model keys out of `VITE_*` variables, browser bundles, examples, screenshots and logs. The browser never receives them. A person's own AI key is entered in the app, sent once over HTTPS and sealed server-side; see [Security](SECURITY.md). Fixture data stays visibly labelled synthetic.

## 4. npm scripts

| Command | Behavior |
|---|---|
| `npm run dev` | `scripts/dev.mjs`: API (tsx, port 3000) and Vite (port 5173) with process cleanup |
| `npm run typecheck` | `tsc --noEmit` for contracts, engine, api and web |
| `npm run lint` | Alias for `typecheck` |
| `npm test` | Vitest: engine (`packages/engine/test`), API services and routes (`apps/api/test`), and web indicator and text logic (`apps/web/src`) |
| `npm run build` | Vite build into `apps/web/dist`, then esbuild bundles `apps/api/dist/{server,migrate,backup}.mjs` |
| `npm run db:migrate` | Apply pending migrations (built bundle) |
| `npm run db:backup` | Consistent SQLite backup (built bundle) |
| `npm start` | Serve the built web app and API from one origin; migrates on start |

There is no `test:e2e` script; browser checks so far were manual. One test file: `npx vitest run packages/engine/test/smaCross.test.ts`; one test: add `-t "name"`. The opt-in live AI test runs only with `TRACE_AI_LIVE=1`.

## 5. Development origin and Windows details

Vite runs on port 5173 and proxies `/api` to Node on 3000, including the `/api/v1/stream` upgrade. Browser requests remain relative to the frontend origin. In production, the API serves the built assets on the same HTTPS origin.

On Windows, keep dependency installation and execution in the same environment; a native SQLite binding installed for Windows must not be copied into a Linux image. `better-sqlite3` is pinned to `^12.11.1` because 13.x crashed on Windows Node 22. Use PowerShell's `Copy-Item` when copying the environment template, or the equivalent in the chosen shell.

## 6. First running-app smoke path

Verify `/healthz`, `/readyz`, `POST /api/v1/session`, historical series load, a stream subscription, one snapshot evaluation, and an actual agent tool call. Use two isolated browser sessions to check ownership. Link any failure to the relevant [troubleshooting entry](TROUBLESHOOTING.md) before expanding features.
