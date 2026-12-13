# Trace

**A live market chart that people and AI agents read the same way.** Trace draws Twelve Data prices
with the speed and feel of a trading terminal. Every number it shows is an exact decimal computed by one
engine. An agent can read that same chart over HTTP or MCP and get the same bars, the same revision and the same numbers.

- Live: **https://trace.42studio.fit**
- For agents: [`/llms.txt`](https://trace.42studio.fit/llms.txt), [`/api/v1/agent/chart`](https://trace.42studio.fit/api/v1/agent/chart?symbol=BTC/USD&format=text), MCP at `/mcp`
- **The chart is our own.** [`packages/chart`](packages/chart/README.md) is written from scratch, with no dependencies, 21 kB gzipped.
  - Trace runs on it; Lightweight Charts has been removed.
  - Edge-case lab at [`/lab`](https://trace.42studio.fit/lab): drop the connection, gaps, late and duplicate candles, malformed data, a tick storm, and leak accounting for destroy.
  - One script tag, no build: [`/embed/`](https://trace.42studio.fit/embed/).

## How it was built

- **Research first.** Before writing any code I researched the product and the tools traders already use, and wrote
  the design pack in [`trace-documentation/`](trace-documentation/trace-documentation/README.md):
  - product requirements and a prioritised feature list;
  - architecture and a decision log;
  - the HTTP and WebSocket contracts;
  - a test plan with hand-calculated fixtures;
  - sources.

  The coding sessions started from that pack: at the start I handed the AI every document, so the code follows
  decisions that were made before it was written.
- **Then the event task.** The brief on 13 December asked for our own chart library. [`packages/chart`](packages/chart/README.md)
  was written from scratch that day, and Trace was moved onto it. Lightweight Charts was removed.

## The brief, point by point

| The brief asks for | Where it is | Checked how |
|---|---|---|
| History, then a live stream with no flicker, leaks or layout jumps | `createChart` → `setData` → `update` / `pushTick`. Paints are coalesced to one per frame, and the axis width only ever grows | `/lab` on live BTC/USD: a tick storm of 4,800 updates gave 300 paints. Trace's Stress ×100 runs at 60 fps |
| Scaling, pan, zoom, crosshair, timeframe switching | `core/` (pure TS): slots on a time grid; timeframes aggregate to coarser multiples | 41 unit tests, and browser runs in Trace and `/lab` |
| Reconnects, out-of-order updates, duplicates, missing intervals | The edge-case table in [`packages/chart/README.md`](packages/chart/README.md#live-feed-what-happens-in-each-edge-case) | `/lab` buttons on the live feed: 60/60 duplicates ignored, 7 malformed updates rejected, gap then late candles, drop and resync |
| State, data and scale math, and rendering in separate layers | `core/` → display list → `render/canvas.ts` → `input/dom.ts`. The core never touches the DOM | Core tests run in Node with no browser |
| Clear API: init, data, live updates, resize, destroy | `createChart(el, opts)`, `setData`, `update`, `resize`, `destroy` | `destroy()` removed 11/11 listeners, 1/1 timer, 1/1 observer and 2/2 canvases |
| Works anywhere, no framework | One script tag, no build: [`/embed/`](https://trace.42studio.fit/embed/) (19 kB brotli). Trace itself is the React host | Embed page in the browser. **Touch not yet tried on a real phone** |
| Ports to Flutter | [`Porting to Flutter`](packages/chart/README.md#porting-to-flutter): the core and display list map one-to-one to Dart and `CustomPainter` | A design note, not a port |
| At least two capabilities missing from the usual tools | Echoes (history, not a forecast), visible gaps and data-quality counts, measure with drawdown and run-up, drawings anchored to candles. In Trace: an AI that draws on the chart and reads your drawings, Agent Pen (MCP), phone-call alerts | See [capabilities](packages/chart/README.md#capabilities-beyond-a-standard-trading-chart) |
| Data hygiene | Raw series stay inside the closure; test hooks exist only in dev or with `?debug`; only the visible range is drawn | [What it does not do](packages/chart/README.md#data-hygiene-and-what-it-does-not-do) is stated plainly |
| Decisions, including what did not work | [Decisions](packages/chart/README.md#decisions) and [Tried and dropped](packages/chart/README.md#tried-and-dropped) | |

## Two-minute demo

1. **Open the chart.** BTC/USD 1-minute candles are live from Twelve Data. Switch intervals with keys `1`–`5`
   (1m, 5m, 15m, 1h, 1D). Search instruments with `Ctrl/⌘ K`.
2. **Find crossings.** Click *Find crossings* to find every close that crossed above its 20-bar average.
   - The server re-checks it on a frozen snapshot ("verified on snapshot").
   - Click any match: the chart shades the two bars and draws the exact operands, C[t], SMA[t], C[t−1] and SMA[t−1], as price lines.
   - *What happened next* shows how price moved 5, 10 and 20 bars after each match.
3. **Test the next close.** Drag the handle on the chart. The panel shows exactly which price the next completed
   bar must beat to close above its average. The price you try is hypothetical and never becomes market data.
4. **Ask Trace.** Ask a question in plain English. The model reads the snapshot only through engine tools. Each number
   in its answer is a chip that comes from the engine and links to the bars behind it. A number with no engine source
   is flagged. With no AI key, *Explain with engine facts* gives the same facts without any model.
5. **Draw, then ask.** Circle a few candles with the pen and ask "what happened here?". Trace is told what you see
   (symbol, interval, which candles are on screen) and what you just drew, with engine facts about those candles.
   It answers about your drawing and can mark the chart or change it: switch interval, add an indicator, zoom, set an alert.
6. **Echoes.** *Find echoes* finds the past windows whose shape most resembles the latest candles and draws what came
   after each. History, not a forecast.
7. **Agent Pen.** Open the *Agent* tab and create a private link. Your own agent (Claude Code, Claude Desktop, any MCP
   client) can then see your chart, draw on it and change it while you watch. *What your agent sees* shows exactly what it reads.
8. **Use with agents.** Copy the curl or `claude mcp add` line. The agent gets the chart you are looking at.
9. **Speed.** On live crypto the quote shows a chip such as "110 ms from exchange": exchange trade time to the paint that shows it, measured in your browser.
   Press `P` for the HUD (with the exchange→server and server→screen legs), then *Stress ×100*: a synthetic 1,000 ticks/s feed.
   Frames, receive→paint latency and the share of highs and lows kept are measured live.
10. **Share.** *Pin this view*, then *Share*. The link opens read-only in any browser, with a SHA-256 over the frozen bars
   that anyone can recompute.

## Connect your AI provider (bring your own key)

Open **Settings** (gear icon, or `,`), then:

1. Choose Gemini, Claude or OpenAI.
2. Paste the key. Trace checks it at once and loads the models that key can use.
3. Choose a model, then *Test connection*, then *Save key*.
4. Back on the chart, open **Ask Trace** (`/`).

How the key is handled:
- It is sent once over HTTPS and sealed server-side, encrypted per session.
- It is never sent back to the browser (only a hint such as `…a1b2`) and never written to logs.
- *Remove key* deletes it.

The model never does arithmetic. It can call at most three engine tools: `readSnapshot`, `readEvidence` and
`evaluateRule`. Claude requests use server-side model fallbacks.

## For agents

```bash
# Plain-language chart summary, every number from the engine
curl -s 'https://trace.42studio.fit/api/v1/agent/chart?symbol=BTC/USD&interval=1min&format=text'

# JSON: bars, SMA/EMA/RSI/Bollinger series, citable fact ledger, dataRevision, contentHash
curl -s 'https://trace.42studio.fit/api/v1/agent/chart?symbol=BTC/USD&bars=100&indicators=sma:20,rsi:14'

# MCP (Streamable HTTP): list_instruments, describe_chart, get_bars, evaluate_sma_cross, next_close_threshold, find_echoes
claude mcp add --transport http trace https://trace.42studio.fit/mcp

# Agent Pen: a private link from the Agent tab adds get_view, draw, clear_drawings and control_chart for that person's chart
claude mcp add --transport http trace-live 'https://trace.42studio.fit/mcp?live=tlv_…'
```

The public API is read-only, CORS `*` and rate-limited. It never makes the server fetch new data from Twelve Data,
so agent traffic cannot use up the data budget. OpenAPI: `/api/v1/openapi.json`.

## Why the numbers can be trusted

- **One engine.** The browser's instant preview (Web Worker) and the server's result run the same TypeScript code
  (`packages/engine`). Saved, shared and agent-facing results always come from the server, bound to an immutable snapshot.
- **Exact decimals.** Prices travel as decimal strings and are computed with 40 significant digits.
  - Display rounding never decides a comparison.
  - Missing data is `insufficient_data`, never "false".
  - A zero denominator is `unavailable`, never NaN.
- **Hand-checked tests.** The engine tests use fixtures calculated by hand, not values copied from the code under test.
- **Cross-check with Twelve Data.** `POST /api/v1/snapshots/:id/verify` compares Trace's indicator values with Twelve Data's own.
  In a recorded run on BTC/USD 1min, SMA20 matched on 101 of 101 points.

## Status: implemented vs verified

| Area | Implemented | Verified by |
|---|---|---|
| Live chart: candles, SMA, intervals 1m–1D, quote strip, palette, keyboard | yes | browser, local and production build; Twelve Data demo key (REST polling) |
| Our own chart library (`packages/chart`), with Trace running on it. Covers candles, volume, lines, panes, pan, zoom, pinch, crosshair, measure, timeframe aggregation, gaps, feed status, echoes and host layers | yes | 41 unit tests, with hand-worked indicator and range maths. The `/lab` page ran against live Twelve Data BTC/USD: gap then late candles, duplicates (60/60 ignored), malformed data (7 rejected), a tick storm (4,800 updates → 300 paints), a dropped connection and resync, and destroy (11/11 listeners, 1/1 timer, 1/1 observer, 2/2 canvases removed). Trace's headless e2e passed: drawings and AI marks stay on their candles through 500-bar prepends, zoom and reload; Agent Pen worked. **Touch not yet tried on a real phone** |
| Indicators: EMA, Bollinger, RSI pane | yes | engine fixture tests; browser |
| SMA-cross, return and prior-high rules, with evidence and operand lines | yes | engine and API tests; browser |
| Next-close scenario (drag) and outcomes table | yes | tests reproduce the docs example exactly; browser |
| Snapshots, share links (SHA-256), revoke | yes | API tests; browser end to end with a fresh browser |
| Public agent API, `llms.txt`, MCP, OpenAPI | yes | API tests; smoke test against the deployed site |
| AI analyst, bring your own key (Gemini, Claude, OpenAI) | yes | unit tests with fake providers; a bogus key is rejected cleanly in the browser. **A real model answer has not been verified yet:** no key was available |
| Speed HUD and Stress ×100 | yes | headless Chromium, local build (below) |
| Voice mode: talk to Ask Trace, answers spoken by Fish Audio (browser voice as fallback). Interrupt with the button or Space (no automatic barge-in) | yes | API tests; real Fish Audio speech through `/api/v1/voice/speech` locally and in production (first audio byte about 0.9–1.5 s). Microphone flow not yet tried by a person |
| Drawings anchored to candles (by bar id), view and newest-drawing context for the AI | yes | headless browser: pen and AI marks stay on the same candles after 500-bar history loads, zoom and reload |
| Talk to the chart: the AI switches series/interval, adds indicators, zooms, sets alerts, runs a scan, shows echoes | yes | parser tests; browser applies the actions (driven through Agent Pen). **Not yet seen from a real model answer** |
| Echoes (shape match on past windows) | yes | hand-calculated engine tests; MCP `find_echoes` test; browser |
| Agent Pen (private live link, MCP `get_view` / `draw` / `clear_drawings` / `control_chart`, Agent's-eye view) | yes | API tests; headless browser with a scripted MCP client. **Not yet tried with Claude Code or Claude Desktop** |
| Exchange→screen latency (Binance trade time to paint) | yes | headless browser against production from Dubai, 40 s: p50 262 ms, p95 328 ms. Exchange→server 175 ms p50 (includes the bridge's 100 ms trade window; it was 262 ms with a 250 ms window); server→screen 79 ms p50. Clock sync ±69 ms. The first 5 s after a connect are skipped (they measure the snapshot download) |
| Phone calls (Twilio): the AI asks "want a call when it hits?" and takes the number; `@call` price alerts watched on the server (they ring with the tab closed), `@remind` reminder calls, 📞 beside every level, Settings → Phone calls | yes | API tests with a fake Twilio (crossing → one call, one-shot, caps, ownership, Twilio refusals); browser: number saved and masked, 📞 arms a server alert, bell off cancels it. A real call reached the owner's phone on 13 Dec. The trial account refuses inline TwiML, so each call's script is now served from a one-time link, voiced by Fish Audio, and the call listens for up to 3 spoken questions. **That Trace-voiced, two-way call has not been heard by the owner yet** |
| Twelve Data WebSocket streaming | yes | fake-socket tests; in production (hackathon key) the server logs "twelve data price stream open" and a browser received BTC/USD price updates every 1–3 s (13 Dec). The demo key is refused by the WebSocket, so it falls back to REST polling |

Measured locally on 13 Dec, after the switch to our own chart. Setup: headless Chromium at 1440×900, production build, Stress ×100, 12 s window.

| Measure | Result |
|---|---|
| Frames per second | 60 |
| Updates received / chart paints | 39/s / 40/s (one paint per update; many updates in one frame still give one paint) |
| Receive→paint p50 | 9.4 ms |
| Receive→paint p95 | 15.7 ms |
| Main-thread apply p95 | 0.10 ms |
| Highs and lows kept | 100% (463 forming candles checked) |
| Cold load (DOMContentLoaded) | 0.39 s |
| Main JavaScript (brotli), chart included | 206 kB |

Tests: `npm test` runs 650 tests in 47 files: 647 pass, 41 of them for the chart library, and 3 opt-in live-provider tests are skipped. `npm run typecheck` is clean. After deploy, `node scripts/smoke.mjs https://trace.42studio.fit` passes 14/14, and a headless browser run finds and verifies crossings on 1m and 1D.

## Twelve Data credits

The server has one credit governor: 8 credits per minute and 800 per day by default (free plan). A person's request
is always admitted before background polling.

| Action | Credits |
|---|---|
| First load of a symbol and interval | 1 |
| Each older-history page | 1 |
| Poll, when the WebSocket is not allowed | 1 every `TRACE_POLL_SECONDS` per watched symbol |
| Reconcile an ended bar | 1 |
| Quote | 1, cached 60 s (+1 for market state on stocks) |
| Search | 1, cached 10 min |
| Verify | 1 per uncached check |
| Agent API and MCP | 0. They read only what is already loaded |

## Run it

```bash
npm ci
npm run dev        # API :3000 + Vite :5173 (fixture feed unless TRACE_FEED_MODE includes live)
npm test           # Vitest
npm run build && npm start
node scripts/smoke.mjs http://localhost:3000   # end-to-end smoke test (14 checks)
```

Configuration is described in `deploy/trace.env.example`. Design docs, contracts and examples are in
`trace-documentation/trace-documentation/`.

## Before and during the event

The Trace workspace was prepared before the task release (13 December, 12:12 Dubai), from the research pack described
above. The chart library and the work listed in [`CHANGELOG.md`](CHANGELOG.md) were done during the event.

Trace shows facts, not forecasts or investment advice.
