# @trace/chart

A candlestick chart for live market data, written from scratch for the Twelve Data hackathon. It has no
dependencies: no Lightweight Charts, Chart.js, uPlot or D3, and no framework in the core. It is the chart inside
[Trace](https://trace.42studio.fit).

- **3,355 lines of TypeScript.** Bundled alone: 59 kB minified, **21 kB gzipped**.
- **Three ways to use it.**
  - A TypeScript import (`import { createChart } from '@trace/chart'`).
  - An ES module (`dist/trace-chart.js`).
  - A plain `<script>` that sets `window.TraceChart`.
- **Three pages run it:**
  - `/` is Trace itself, in React.
  - `/lab` is the edge-case lab, in plain TypeScript.
  - `/embed/` is a single HTML file using the script tag, with no build step.

```js
const chart = TraceChart.createChart(document.getElementById('chart'), { theme: TraceChart.DARK });
chart.setData(bars, { interval: '1m', symbol: 'BTC/USD' });   // history: { time (ms), open, high, low, close, volume? }
chart.update(bar);                                           // a whole candle from the feed (new, changed, late or a duplicate)
chart.pushTick({ time: Date.now(), price: 48231.5 });        // or raw trades: aggregated into the forming candle
chart.setTimeframe('5m');                                    // re-aggregated in place, live updates keep flowing
// Resizing is automatic (ResizeObserver, plus devicePixelRatio changes); chart.resize(w, h) forces a size.
chart.destroy();                                             // canvases, listeners, observers, timers, frames: all gone
```

## Layers

```
core/      pure TypeScript, no DOM: series store, time scale, price scale, ticks, analytics, scene (display list)
render/    canvas: turns the display list into pixels (2 canvases, devicePixelRatio, pixel snapping)
input/     DOM: Pointer Events → pan, zoom, pinch, crosshair, measure, keyboard (one AbortController)
chart.ts   the glue: schedules paints (one per frame), watches size and pixel ratio, owns the lifecycle
```

- The **core** never touches the DOM. It produces a flat **display list**: rect, line, polyline, text, ellipse,
  hatch, clip, and one batched `candles` primitive made of typed arrays.
- Each **renderer** draws that list and nothing else. The canvas renderer is under 300 lines. Anything else that
  can draw rectangles, lines and text can draw the same list.
- `core/` has no `window` or `document`, so its tests run in Node without a browser (41 tests, `packages/chart/test`).

### Porting to Flutter

- **The core:** port `core/` to Dart file by file. It is plain arithmetic over arrays, with no DOM or framework calls.
- **Drawing:** the display list maps one to one onto a `CustomPainter`:
  - `rect` → `drawRect` / `drawRRect`
  - `line` / `poly` → `drawPath`
  - `text` → `TextPainter`
  - `candles` → one pass of `drawRect` (or `drawRawPoints` for the wicks)
- **Input:** `input/dom.ts` becomes a `GestureDetector`:
  - `onScaleUpdate` handles pinch and pan;
  - a long press shows the crosshair;
  - `Listener` handles the wheel.
- **Lifecycle:** the scheduling in `chart.ts` (dirty flags, one paint per frame) maps to `markNeedsPaint`.

## Live feed: what happens in each edge case

Every case below is exercised by tests (`test/series.test.ts`, `test/model.test.ts`). The lab page triggers each
one on demand against the real Twelve Data feed.

| Event | Behaviour |
|---|---|
| New candle | Appended. If the view was following the latest candle, it keeps following. If you had scrolled back, nothing moves. |
| Update to the forming candle | Replaced in place. Many updates within one frame cause **one** paint. |
| Late candle (out of order) | Inserted in its place. Counted as "late". The view does not jump. |
| Duplicate candle | Identical copies are ignored and counted. A changed copy is applied as a correction. |
| Late tick | It can widen the candle's high or low, but never moves the close (a later trade has already set it). |
| Duplicate tick | Dropped, using a ring of the last 64 tick keys. |
| Malformed data (NaN, high < low, missing fields) | Rejected and counted. Nothing is drawn from it. |
| Missing intervals | A 24/7 market shows a hatched "30m missing" band. A market that closes shows a thin seam at the closure, with the gap removed. |
| Reconnect | The host passes the resynced history to `merge()`: new candles are inserted, changed ones corrected, the rest counted as already there. Nothing is drawn twice. |
| History paging (older candles) | `prependHistory()` keeps every candle on screen at the same pixel. |
| Feed status | `LIVE`, `STALE · no update for 40s`, `RECONNECTING`, `PAUSED`. If the host never reports a status, the chart infers one: live while updates arrive, stale when they stop, and nothing before the first update. |

The status corner lists only what actually happened ("1 gap (30 missing) · 60 duplicates ignored · 7 rejected").

## No flicker, no leaks, no layout jumps

- **Two canvases.** The base canvas holds the grid, candles, lines and axes. The overlay canvas holds the
  crosshair, labels and countdown. Moving the pointer repaints only the overlay.
- **One paint per frame.** Changes set a dirty flag, and a single `requestAnimationFrame` draws.
  - In the lab, 4,800 tick updates in 5 s caused 300 paints.
  - Resizing paints synchronously inside the `ResizeObserver` callback, so a resized canvas is never shown blank.
- **Crisp at any zoom.** Candles are drawn in device pixels with odd widths, so wicks sit exactly on a pixel at any
  `devicePixelRatio`. A `matchMedia` watch repaints when the window moves to a screen with a different pixel ratio.
- **Stable layout.**
  - The price-axis width only grows, so labels going from 99.99 to 100.00 never shift the plot.
  - Slots are anchored to the first candle's time, so prepending history never moves the view.
- **Destroy is accounted.**
  - The lab wraps `addEventListener`, `requestAnimationFrame`, timers and `ResizeObserver`, then counts what
    `createChart` added and what `destroy` removed.
  - Measured in Chromium: 11/11 listeners, 1/1 timer, 1/1 observer and 2/2 canvases removed; 0 frames pending; 0 left.
  - `debug()` returns the chart's own counters.

## Capabilities beyond a standard trading chart

1. **Echoes: history, not a forecast.** `showEchoes()` finds the past windows whose shape best matches the latest
   candles: correlation of z-scored log returns, non-overlapping. It draws what came after each one, with the
   median and quartile spread.
   - The projection is labelled on the canvas: "history, not a forecast".
2. **Honest data.** Missing intervals are drawn, not silently closed up. The status corner counts gaps, duplicates,
   late candles, corrections and rejected data.
   - A trading chart usually hides all of these.
3. **Measure with risk numbers.** Shift-drag (or `setSelection`) shows change, high/low, maximum drawdown, maximum
   run-up, volatility (sample standard deviation of returns) and missing intervals for any range.
   - Drawdown compares each candle's low with the peak *before* it, so a single candle's own range never counts.
4. **Drawn data stays on its candle.** Shapes and markers are anchored to time and price, not to array indexes. They
   stay on the same candle through history loads, timeframe switches and late inserts.

In Trace, the same chart also carries:
- an AI copilot that draws on the chart;
- freehand drawings the AI reads and answers about;
- an agent link (MCP) that lets someone's own AI agent draw on their screen;
- phone-call price alerts.

## Decisions

| Decision | Why |
|---|---|
| Canvas 2D, not SVG or WebGL | SVG slows down with thousands of nodes during a tick storm. WebGL costs more code and setup for a chart that draws a few thousand rectangles. Canvas 2D keeps up with Trace's synthetic 1,000 ticks/s stress feed (numbers in Trace's README). |
| A display list between the model and the canvas | It keeps the core testable without a browser and portable (Flutter, server-side PNG). The lab and the tests read the same primitives. |
| Slots on a time grid, not array positions | Prepends, late inserts and timeframe switches never move what you are looking at. Gaps become visible instead of disappearing. |
| `show` vs `collapse` gaps | 24/7 crypto shows real holes. Stocks and FX collapse nights and weekends, as traders expect. `auto` follows the `continuous` flag the host passes with the data. |
| Late ticks never move the close | The close is the latest trade. A delayed packet must not rewrite it. |
| Timeframes only aggregate to coarser multiples | 1m → 5m is exact from the data. 5m → 1m would be invented candles. |
| Numbers inside the chart are `Number` | The chart only places pixels. In Trace, every number that decides something (rules, evidence, AI facts) is an exact decimal computed by the engine, never by the chart. |
| Host-drawn layers (`addLayer`, `custom` primitive) | Trace paints its AI marks, drawings and evidence inside the chart's own frame and clip, in the same paint, so they never lag a frame behind. |

## Tried and dropped

- **Lightweight Charts.** Trace ran on it before the event. Its coordinates are array positions, so loading older
  history shifted every drawing, and Trace had to re-anchor its marks by bar id after each load. Our chart anchors to
  time slots, so this cannot happen. It was also not allowed by the brief.
- **An opaque chart background.** It looked like a box pasted on the card. The background is now transparent, and a
  separate `surface` colour backs the labels.
- **Decimals from the data.** Float noise gave 8 decimals on a 2-decimal price. The precision is now capped by
  magnitude, which a test covers.
- **Twelve Data's WebSocket.** The demo key is refused, so Trace's server polls REST. For real-time crypto it streams
  public Binance trades. The chart does not care which feed it gets.
- **Automatic voice barge-in in Trace.** It never worked reliably in a real room, so interrupting is a button or Space.

## Data hygiene, and what it does not do

- **No globals.** The chart keeps its data in closures: nothing on `window`, and nothing in the DOM but its root element and two canvases.
  `lastBar()` and `barAt()` return copies, and input arrays are copied in, so a host mutating its array cannot
  change the chart and the reverse.
- **No raw market data on `window` in production.** Trace's headless-test hooks (`window.__trace*`) exist only in
  development builds or with `?debug` in the URL.
- **The API key never reaches the browser.** The Twelve Data key stays on Trace's server, and the browser only talks
  to Trace's API.
- **Honest limit:** anything a browser renders can be read by the person using it, through devtools, the network
  panel or the canvas pixels. This is hygiene, not copy protection. Real protection of the data is the server's job:
  the key, rate limits and ownership checks.
