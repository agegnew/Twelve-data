# Changelog

## During the event (13 December 2026, 12:12–19:12 Dubai)

- **Our own chart library, `packages/chart`** (the event task), written from scratch with no dependencies:
  - pure-TS core, display list, Canvas 2D renderer and DOM input;
  - live updates, gaps, duplicates and late candles;
  - timeframe aggregation, panes, crosshair, measure, echoes;
  - `destroy()` leak accounting.
- Trace moved onto it; Lightweight Charts removed.
- `/lab`: a chaos and leak lab on the live feed.
- `/embed/`: one script tag, no build.
- Test hooks are now only in dev builds or with `?debug`.
- Phone calls (Twilio):
  - price alerts and reminders that ring with the tab closed;
  - the number can be given in the chat (Settings is optional);
  - calls speak in Trace's voice (Fish Audio) and answer up to three spoken questions.
- The workspace is one screen: the page never scrolls, only the panels do. The sidebar compacts on short screens.
- The last-price tag hides the axis labels it would cover; the crosshair's time label hides, whole, the time labels it touches.
- `/embed/` works on a site with a strict Content-Security-Policy: the build moves the example's code into `example.js`.
- The status bar's "updated" counts from the last prices received (Twelve Data stamps its stream to the minute).
- Asked for a call with no number saved, Trace sets the call up and shows the number field under the answer.

## Before the event (up to 12 December 2026)

- Live chart on Twelve Data: candles, SMA, intervals 1m–1D, quote strip, instrument search, keyboard control.
- Indicators EMA, Bollinger and RSI, computed by the shared engine in a Web Worker.
- Rules: SMA cross, return over k bars, prior-high breakout. Each match comes with exact operands drawn on the chart.
- Immutable snapshots with server-side verification, the next-close scenario and the outcomes table.
- Share links: read-only, revocable, with a SHA-256 over the frozen bars.
- Agent surface: `/api/v1/agent/chart`, `/llms.txt`, OpenAPI and an MCP endpoint.
- AI analyst with a key you bring (Gemini, Claude or OpenAI). The model uses engine tools, and a number firewall checks its answers.
- Speed HUD and a synthetic 1,000 ticks/s stress feed.
- Voice mode for Ask Trace. Speech recognition runs in the browser. Fish Audio speaks the answers, sentence by sentence, through the server. Trace then listens again for the follow-up.
- A Twelve Data credit governor, a smoke test and deployment to a shared host as its own isolated compose project.
- An adversarial review (40 findings) and three fix rounds. Results:
  - linear-time engine (SMA500 on 5,000 bars: 1.3 s to under 0.1 s);
  - provider-gap coverage, so 1D and stock series evaluate;
  - a persisted daily credit budget;
  - stream rate limits and a heartbeat watchdog;
  - storage and write budgets, and session purging;
  - deadlines on every step of a run.
  542 tests pass.
