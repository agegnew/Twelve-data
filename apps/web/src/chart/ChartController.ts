import type { Bar, SeriesIdentity } from '@trace/contracts';
import { type Bar as ChartBar, type Chart, createChart, type Marker, type Painter, type Shape, type ViewApi } from '@trace/chart';
import { barStartSec, type MarketChange } from '../state/marketStore.ts';
import { evidenceLines, focusBars, focusPill, LineStyle, type EvidenceFocusInput, type FocusInfo } from './evidenceFocus.ts';
import { IndicatorLayer, type IndicatorSink } from './indicatorLayer.ts';
import type { IndicatorSpec } from './indicatorStore.ts';
import { legendFor, quoteDecimals, type LegendState } from './legend.ts';
import { PerfMeter } from './perf.ts';
import { type EchoDraw, ECHO_COLORS } from './primitives.ts';
import { applied as exchangeApplied, painted as exchangePainted } from './exchangeLatency.ts';
import {
  type Annotation,
  AnnotationLayer,
  type AnnoTone,
  type ChartPrimitive,
  type DrawPt,
  EchoLayer,
  EvidenceFocusLayer,
  FrameProbe,
  type PrimitiveHost,
  ScenarioLayer,
  type ScreenShape,
  type Target,
  toneColor,
  UserDrawLayer,
  type UserPt,
  type UserShape,
} from './primitives.ts';
import { C, FONT } from './theme.ts';
import { anchorOf, viewRangeIn, type ViewAnchor } from './viewport.ts';

/** Echoes as the chart keeps them: by candle id, with each echo's path as ratios to the anchor close. */
export interface EchoSpec {
  nowFrom: string;
  nowTo: string;
  echoes: Array<{ fromBarId: string; toBarId: string; ratios: number[]; label: string; end: string }>;
  selected: number | null;
}

export type { EvidenceFocusInput, FocusInfo } from './evidenceFocus.ts';
export type { LegendState } from './legend.ts';

export interface BarSource {
  /** The series these bars belong to (the market store has one; used to scope the latency meter). */
  readonly seriesKey?: string;
  bars: Bar[];
  indexOf(id: string): number | undefined;
  subscribe?(fn: (c: MarketChange) => void): () => void;
}

/** Where the chart looks after a source change. By default it jumps to the latest bar. */
export interface SourceView {
  /** Keep the bars on screen in place, matched by bar id, unless the view was following the latest bar. */
  keep?: boolean;
  /** Show this stored range (e.g. a snapshot's visibleRange) when both its bars exist in the new source. */
  range?: { fromBarId: string; toBarId: string } | null;
}

export interface ViewportInfo {
  atLatest: boolean;
  fromIndex: number;
  toIndex: number;
}

export interface MatchMarker {
  barId: string;
  direction: 'up' | 'down';
}

/** Horizontal labelled price line (evidence operands, next-close boundary). Price is a chart coordinate only; the title carries the exact decimal. */
export interface PriceLineSpec {
  id: string;
  price: number;
  title: string;
  tone: 'close' | 'average' | 'boundary' | 'assumed';
  dashed?: boolean;
}
/** What Ask Trace drew: labelled levels and trend lines between two bars. Prices are chart coordinates only. */
export interface AiDrawingSpec {
  lines: { price: number; title: string; tone: AnnoTone }[];
  trends: { fromBarId: string; fromPrice: number; toBarId: string; toPrice: number; title: string }[];
  marks: Array<
    | { kind: 'circle' | 'arrow' | 'text'; barId: string; toBarId?: string; price: number | null; low?: number; high?: number; up?: boolean; tone: AnnoTone; label: string }
    | { kind: 'path'; points: Array<{ barId: string; price: number }>; tone: AnnoTone; label: string }
    | { kind: 'box' | 'highlight'; fromBarId: string; toBarId: string; low: number | null; high: number | null; tone: AnnoTone; label: string }
    | { kind: 'zone'; low: number; high: number; tone: AnnoTone; label: string }
  >;
}
/** Hypothetical next-close overlay. Never written into the candle series. */
export interface ScenarioOverlay {
  anchorBarId: string;
  boundary: number | null;
  assumed: number | null;
  position: 'above' | 'at' | 'below' | null;
}
export interface PerfStats {
  fps: number;
  ticksPerSec: number;
  paintsPerSec: number;
  /** Main-thread time to apply the last frame's changes to the chart. */
  lastPaintMs: number;
  /** 95th percentile of that time over the recent frames. */
  p95PaintMs: number;
  /** Median receive → paint latency (0 until measured; see latencyP50Ms). */
  tickToPaintMs: number;
  bars: number;
  /** Receive → paint latency, measured from the update reaching the chart to the canvas paint that shows it. */
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  ticksPerPaint: number | null;
  /** From navigation start to the first painted candle. */
  timeToFirstCandleMs: number | null;
  /** Forming bars whose painted high/low was checked against every observed tick, and how many lost an extreme. */
  extremesChecked: number;
  extremesMismatched: number;
  /** Slowest recent indicator step in the worker (engine time, ms). */
  indicatorMs: number | null;
}

type LineGroup = 'external' | 'focus' | 'scenario' | 'ai';
interface LineDef extends PriceLineSpec {
  style?: LineStyle;
}
interface DrawnLine {
  id: string;
  price: number;
  title: string;
  color: string;
  width: number;
  dash: boolean;
}

const ms = (bar: Bar) => barStartSec(bar) * 1000;
const toChartBar = (b: Bar): ChartBar => ({ time: ms(b), open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), ...(b.volume !== null ? { volume: Number(b.volume) } : {}) });
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const TONE_COLOR: Record<PriceLineSpec['tone'], string> = { close: C.ink100, average: C.avg, boundary: C.mark, assumed: C.warn };
const SCENARIO_POSITION: Record<'above' | 'at' | 'below', string> = { above: 'above SMA', at: 'at SMA', below: 'below SMA' };

/** The most common spacing between consecutive candles: the series' interval, without trusting any one gap. */
function inferInterval(bars: readonly Bar[]): number {
  const counts = new Map<number, number>();
  const n = Math.min(bars.length, 400);
  for (let i = Math.max(1, bars.length - n); i < bars.length; i++) {
    const d = ms(bars[i]!) - ms(bars[i - 1]!);
    if (d > 0) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let best = 60_000;
  let seen = 0;
  for (const [d, c] of counts) if (c > seen || (c === seen && d < best)) [best, seen] = [d, c];
  return best;
}

/**
 * Imperative owner of the chart. The chart is our own library (@trace/chart, packages/chart): a renderer only, while
 * canonical bars, evidence and provenance live elsewhere. Trace addresses candles by their index in the loaded bars
 * (and by bar id for anything stored); a small bridge below maps those indexes to the chart's time-based scales, so
 * Trace's layers (AI marks, the person's drawings, echoes, evidence focus, the scenario handle) paint inside the
 * chart's own frame. Live changes are applied as they arrive; the chart coalesces them into one paint per frame.
 */
export class ChartController {
  private chart: Chart;
  private indicators: IndicatorLayer;
  private probe: FrameProbe;
  private focusLayer = new EvidenceFocusLayer();
  private annoLayer = new AnnotationLayer();
  private userLayer = new UserDrawLayer();
  private echoLayer = new EchoLayer();
  private echoSpec: EchoSpec | null = null;
  private scenarioLayer: ScenarioLayer;
  /** Layers painted inside the chart's frame, in this order. */
  private prims: ChartPrimitive[] = [];
  readonly perf = new PerfMeter();

  private source: BarSource | null = null;
  /** Start time (ms) of every loaded bar, by index: the bridge between Trace's indexes and the chart's time scale. */
  private times: number[] = [];
  private intervalMs = 60_000;
  private info: { symbol: string; continuous: boolean } = { symbol: '', continuous: false };
  private unsubscribe: (() => void) | null = null;
  private offChart: Array<() => void> = [];
  private pending: MarketChange[] = [];
  private pendingTimes: number[] = [];
  /** Lowest bar index changed by ticks applied since the last frame (Infinity = none). */
  private tailFrom = Infinity;
  private frame = 0;
  private matchMarkers: MatchMarker[] = [];
  private selectedBarId: string | null = null;
  private highlightIds: { window: string[]; focus: string[] } = { window: [], focus: [] };
  /** Resolved highlight columns: [bar index, strong]. */
  private highlightIdx: Array<[number, boolean]> = [];
  private lines: Record<LineGroup, DrawnLine[]> = { external: [], focus: [], scenario: [], ai: [] };
  private externalSpecs: PriceLineSpec[] = [];
  private focus: EvidenceFocusInput | null = null;
  private focusListeners = new Set<(f: FocusInfo | null) => void>();
  private legendListeners = new Set<(s: LegendState | null) => void>();
  /** Start time (ms) of the hovered candle: a time, not an index, so prepended history cannot move it to another bar. */
  private hoverTime: number | null = null;
  private legendTimer = 0;
  private scenario: ScenarioOverlay | null = null;
  private dragFn: ((price: number, done: boolean) => void) | null = null;
  private drag: { pointerId: number; start: number | null; price: number | null; notify: number } | null = null;
  private tween = 0;
  /** The glide in progress, in the current indexes (shifted when older history is prepended mid-glide). */
  private tweenPlan: { start: { from: number; to: number }; target: { from: number; to: number } } | null = null;
  /** What is drawn, kept by candle id so it can be re-resolved whenever indexes move. */
  private aiSpec: AiDrawingSpec | null = null;
  private userSpec: { items: UserShape[]; draft: UserShape | null; hover: string | null } = { items: [], draft: null, hover: null };
  private precision = 2;
  onViewport: (v: ViewportInfo) => void = () => {};

  /** What the layers may ask: answered from the chart's scales through the index ↔ time bridge. */
  private readonly host: PrimitiveHost = {
    logicalToCoordinate: (l) => this.xOfLogical(l),
    getVisibleLogicalRange: () => this.logicalRange(),
    priceToCoordinate: (p) => (Number.isFinite(p) ? this.chart.priceToY(p) : null),
  };

  constructor(private readonly el: HTMLElement) {
    this.chart = createChart(el, {
      // Transparent: the card's own gradient shows through; labels over the data get an opaque backdrop.
      theme: { background: 'transparent', surface: '#12161c', axisBg: '#0d0f15', text: C.text, muted: C.ink400, grid: C.grid, border: C.border, up: C.rise, down: C.fall, accent: C.mark, font: FONT },
      // Trace shows its own legend (CrosshairLegend) and feed status (quote and stage status).
      legend: false,
      status: false,
      watermark: null,
      gaps: 'collapse',
      // Trace labels every time in UTC (legend, evidence, AI answers); the axis agrees.
      timeZone: 'utc',
      rightMargin: 6,
      // The stage element owns keyboard focus and calls handleKey (shared with the toolbar's shortcuts).
      interaction: { keyboard: false },
    });
    const sink: IndicatorSink = {
      setLine: (id, points, style) => this.chart.setLine(id, points, { pane: style.pane, color: style.color, width: style.width, style: style.style ?? 'solid', priceLabel: style.priceLabel ?? false }),
      removeLine: (id) => this.chart.removeLine(id),
      setRsiPane: (on) => (on ? this.chart.addPane({ id: 'rsi', height: 0.25, min: 0, max: 100, guides: [30, 70], label: 'RSI' }) : this.chart.removePane('rsi')),
      setVolume: (on) => this.chart.setOptions({ volume: on }),
      attach: (p) => this.attach(p, 0),
      detach: (p) => this.detach(p),
    };
    this.chart.setOptions({ volume: false });
    this.indicators = new IndicatorLayer(sink, () => this.source?.bars ?? [], () => this.requestFrame());
    this.probe = new FrameProbe(() => {
      const now = performance.now();
      this.perf.painted(now);
      exchangePainted(now);
    });
    this.scenarioLayer = new ScenarioLayer((p) => p.toFixed(this.precision));
    for (const p of [this.probe, this.focusLayer, this.annoLayer, this.userLayer, this.echoLayer, this.scenarioLayer]) this.attach(p);

    // Trace's layers paint inside the chart's frame: under the candles, over them, and on the axes.
    this.chart.addLayer({ id: 'trace-highlight', z: 'below', draw: (p) => this.paintHighlightColumns(p) });
    this.chart.addLayer({ id: 'trace-below', z: 'below', draw: (p) => p.custom((ctx, px) => this.paintPrims(ctx as CanvasRenderingContext2D, px.dpr, 'below')) });
    this.chart.addLayer({ id: 'trace-above', z: 'above', draw: (p) => p.custom((ctx, px) => this.paintPrims(ctx as CanvasRenderingContext2D, px.dpr, 'above')) });
    this.chart.addLayer({ id: 'trace-axes', z: 'axes', draw: (p, v) => this.paintAxisViews(p, v) });

    this.offChart.push(
      this.chart.on('viewChange', () => this.handleRange()),
      this.chart.on('crosshair', (c) => this.handleCrosshair(c ? c.time : null, !!c?.bar)),
    );
    el.addEventListener('pointerdown', this.onPointerDown, { capture: true });
    el.addEventListener('wheel', this.cancelTween, { passive: true });
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.tween);
    window.clearTimeout(this.legendTimer);
    this.endDrag(false);
    this.unsubscribe?.();
    for (const off of this.offChart) off();
    this.el.removeEventListener('pointerdown', this.onPointerDown, { capture: true });
    this.el.removeEventListener('wheel', this.cancelTween);
    this.perf.dispose();
    this.indicators.dispose();
    for (const p of this.prims) p.detached();
    this.prims = [];
    this.chart.destroy();
  }

  /** Who the series is: its symbol (watermark-free legend lives in React) and whether the market ever closes. Crypto
   *  never closes, so a missing interval there is shown as a gap instead of being closed up. */
  setSeriesInfo(id: Pick<SeriesIdentity, 'symbol' | 'assetType' | 'provider'> | null) {
    const next = { symbol: id?.symbol ?? '', continuous: !!id && (id.assetType === 'crypto' || id.provider === 'synthetic_fixture') };
    if (next.symbol === this.info.symbol && next.continuous === this.info.continuous) return;
    this.info = next;
    this.chart.setOptions({ gaps: next.continuous ? 'show' : 'collapse' });
    if (this.source?.bars.length) this.repaintAll();
  }

  setSource(source: BarSource | null, view: SourceView = {}) {
    const anchor = view.keep ? this.viewAnchor() : null;
    this.cancelTween(); // a glide planned in the old source's indexes means nothing in the new one
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.source = source;
    this.pending = [];
    this.pendingTimes = [];
    this.tailFrom = Infinity;
    this.hoverTime = null;
    this.perf.resetWindow();
    this.repaintAll({ sourceChanged: true });
    if (source?.subscribe) this.unsubscribe = source.subscribe((c) => this.queue(c));
    const range = source ? viewRangeIn(source, view.range ?? null, anchor) : null;
    if (range) this.setLogicalRange(range);
    else this.chart.scrollToLatest();
  }

  /** The bar at the middle of the view and the view's extent around it; null when following the latest bar. */
  private viewAnchor(): ViewAnchor | null {
    const bars = this.source?.bars;
    const r = this.logicalRange();
    return bars && r ? anchorOf(bars, r) : null;
  }

  setSmaPeriod(period: number) {
    this.indicators.setRulePeriod(period);
    this.requestLegend(false);
  }

  /** The indicators drawn besides the rule average (from the indicator store). */
  setIndicators(specs: IndicatorSpec[]) {
    this.indicators.setSpecs(specs);
    this.requestFrame();
    this.requestLegend(false);
  }

  hasVolumeData(): boolean {
    return this.indicators.hasVolumeData();
  }

  setMatches(markers: MatchMarker[], selectedBarId: string | null) {
    this.matchMarkers = markers;
    this.selectedBarId = selectedBarId;
    this.paintMarkers();
  }

  /** Shades the supporting window and, more strongly, the focused bars. Presentation only. */
  setHighlight(windowIds: string[], focusIds: string[]) {
    this.highlightIds = { window: windowIds, focus: focusIds };
    this.paintHighlight();
  }

  scrollToBar(barId: string) {
    const idx = this.source?.indexOf(barId);
    if (idx === undefined) return;
    const range = this.logicalRange();
    const width = range ? Math.max(40, range.to - range.from) : 120;
    if (range && idx > range.from + 3 && idx < range.to - 3) return;
    this.setLogicalRange({ from: idx - width * 0.6, to: idx + width * 0.4 });
  }

  returnToLatest() {
    this.cancelTween();
    this.chart.scrollToLatest();
  }

  fitContent() {
    this.cancelTween();
    this.chart.fitContent();
  }

  /** Pans by a fraction of the visible width; negative goes back in time. */
  panBy(fraction: number) {
    this.cancelTween();
    const r = this.logicalRange();
    if (!r) return;
    const shift = Math.sign(fraction) * Math.max(1, Math.round((r.to - r.from) * Math.abs(fraction)));
    this.setLogicalRange({ from: r.from + shift, to: r.to + shift });
  }

  /** Zooms the time axis; factor < 1 zooms in. Keeps the latest bar pinned to the right edge when following it. */
  zoomBy(factor: number) {
    this.cancelTween();
    const r = this.logicalRange();
    const n = this.source?.bars.length ?? 0;
    if (!r || !n) return;
    const width = r.to - r.from;
    const next = Math.min(Math.max(8, width * factor), n + 50);
    if (r.to >= n - 2) this.setLogicalRange({ from: r.to - next, to: r.to });
    else {
      const mid = (r.from + r.to) / 2;
      this.setLogicalRange({ from: mid - next / 2, to: mid + next / 2 });
    }
  }

  /** Keyboard control while the chart has focus. Returns true when the key was used. */
  handleKey(e: KeyboardEvent): boolean {
    if (e.altKey || e.ctrlKey || e.metaKey) return false;
    switch (e.key) {
      case 'ArrowLeft':
        this.panBy(e.shiftKey ? -0.5 : -0.1);
        return true;
      case 'ArrowRight':
        this.panBy(e.shiftKey ? 0.5 : 0.1);
        return true;
      case '+':
      case '=':
        this.zoomBy(0.8);
        return true;
      case '-':
      case '_':
        this.zoomBy(1.25);
        return true;
      case 'Home':
        this.returnToLatest();
        return true;
      case 'f':
      case 'F':
        this.fitContent();
        return true;
      case 'Escape':
        if (!this.focus) return false;
        this.clearFocus();
        return true;
      default:
        return false;
    }
  }

  setWatermark(text: string | null) {
    this.chart.setOptions({ watermark: text });
  }

  visibleIndexRange(): { from: number; to: number } | null {
    const bars = this.source?.bars;
    const r = this.logicalRange();
    if (!bars?.length || !r) return null;
    const from = Math.max(0, Math.ceil(r.from));
    const to = Math.min(bars.length - 1, Math.floor(r.to));
    return from <= to ? { from, to } : null;
  }

  // ------------------------------------------------------------------ the index ↔ time bridge
  /** Time (ms) at a fractional bar index; beyond the loaded bars it steps by the interval (projections). */
  private timeOfLogical(l: number): number {
    const t = this.times;
    const n = t.length;
    if (!n) return 0;
    if (l <= 0) return t[0]! + l * this.intervalMs;
    if (l >= n - 1) return t[n - 1]! + (l - (n - 1)) * this.intervalMs;
    const i = Math.floor(l);
    return t[i]! + (t[i + 1]! - t[i]!) * (l - i);
  }

  /** Pixel x of a fractional bar index (the library places candles by time; fractions interpolate between them). */
  private xOfLogical(l: number): number | null {
    const t = this.times;
    const n = t.length;
    if (!n || !Number.isFinite(l)) return null;
    const sp = this.chart.barSpacing();
    if (l <= 0) return this.chart.timeToX(t[0]!) + l * sp;
    if (l >= n - 1) return this.chart.timeToX(t[n - 1]!) + (l - (n - 1)) * sp;
    const i = Math.floor(l);
    const x0 = this.chart.timeToX(t[i]!);
    if (l === i) return x0;
    return x0 + (this.chart.timeToX(t[i + 1]!) - x0) * (l - i);
  }

  /** Fractional bar index under pixel x. */
  private logicalAtX(x: number): number | null {
    const t = this.times;
    const n = t.length;
    if (!n) return null;
    const sp = this.chart.barSpacing() || 1;
    const time = this.chart.xToTime(x);
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (t[mid]! <= time) lo = mid + 1;
      else hi = mid;
    }
    const i = lo - 1;
    if (i < 0) return (x - this.chart.timeToX(t[0]!)) / sp;
    if (i >= n - 1) return n - 1 + (x - this.chart.timeToX(t[n - 1]!)) / sp;
    const x0 = this.chart.timeToX(t[i]!);
    const x1 = this.chart.timeToX(t[i + 1]!);
    return i + (x1 > x0 ? Math.min(1, Math.max(0, (x - x0) / (x1 - x0))) : 0);
  }

  private logicalRange(): { from: number; to: number } | null {
    if (!this.times.length) return null;
    const from = this.logicalAtX(0);
    const to = this.logicalAtX(this.chart.plotSize().width);
    return from === null || to === null ? null : { from, to };
  }

  private setLogicalRange(r: { from: number; to: number }) {
    if (!this.times.length || !(r.to > r.from)) return;
    this.chart.setVisibleRange(this.timeOfLogical(r.from), this.timeOfLogical(r.to));
  }

  private indexOfTime(time: number): number | null {
    const t = this.times;
    let lo = 0;
    let hi = t.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (t[mid]! < time) lo = mid + 1;
      else hi = mid;
    }
    return t[lo] === time ? lo : null;
  }

  // ------------------------------------------------------------------ Trace's layers inside the chart's frame
  private attach(p: ChartPrimitive, at = this.prims.length) {
    this.prims.splice(at, 0, p);
    p.attached(this.host, () => this.chart.invalidate());
  }
  private detach(p: ChartPrimitive) {
    this.prims = this.prims.filter((x) => x !== p);
    p.detached();
    this.chart.invalidate();
  }

  private paintPrims(ctx: CanvasRenderingContext2D, dpr: number, phase: 'below' | 'above') {
    const { width, height } = this.chart.plotSize();
    const target: Target = {
      useMediaCoordinateSpace: (cb) => cb({ context: ctx, mediaSize: { width, height } }),
      useBitmapCoordinateSpace: (cb) => {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        cb({ context: ctx, bitmapSize: { width: Math.round(width * dpr), height: Math.round(height * dpr) }, horizontalPixelRatio: dpr, verticalPixelRatio: dpr });
        ctx.restore();
      },
    };
    const run = (fn: () => void) => {
      ctx.save();
      fn();
      ctx.restore();
    };
    if (phase === 'below') {
      for (const p of this.prims)
        for (const v of p.paneViews()) {
          const r = v.renderer();
          if (r?.drawBackground) run(() => r.drawBackground!(target));
          if (r && v.zOrder() === 'bottom') run(() => r.draw(target));
        }
      return;
    }
    for (const z of ['normal', 'top'] as const)
      for (const p of this.prims)
        for (const v of p.paneViews()) {
          if (v.zOrder() !== z) continue;
          const r = v.renderer();
          if (r) run(() => r.draw(target));
        }
  }

  /** Labels a layer puts on the scales (the scenario price, the evidence event time). */
  private paintAxisViews(p: Painter, v: ViewApi) {
    const plot = v.paneRect('main');
    const timeAxisY = this.el.clientHeight - 13;
    for (const prim of this.prims) {
      for (const a of prim.priceAxisViews?.() ?? []) {
        if (a.visible && !a.visible()) continue;
        const y = a.coordinate();
        p.rect(plot.w + 1, y - 10, Math.max(52, this.el.clientWidth - plot.w - 2), 20, a.backColor(), undefined, undefined, 2);
        p.text(plot.w + 7, y, a.text(), `600 11px ${FONT}`, a.textColor(), { base: 'middle' });
      }
      for (const a of prim.timeAxisViews?.() ?? []) {
        if (a.visible && !a.visible()) continue;
        const x = a.coordinate();
        const w = a.text().length * 6.6 + 14;
        p.rect(x - w / 2, timeAxisY - 11, w, 22, a.backColor(), undefined, undefined, 2);
        p.text(x, timeAxisY, a.text(), `11px ${FONT}`, a.textColor(), { align: 'center', base: 'middle' });
      }
    }
  }

  private paintHighlightColumns(p: Painter) {
    if (!this.highlightIdx.length) return;
    const sp = this.chart.barSpacing();
    const h = this.chart.plotSize().height;
    for (const [i, strong] of this.highlightIdx) {
      const x = this.xOfLogical(i);
      if (x !== null) p.rect(x - sp / 2, 0, sp, h, strong ? 'rgba(159, 180, 255, 0.30)' : 'rgba(159, 180, 255, 0.10)');
    }
  }

  // ------------------------------------------------------------------ seams for the analysis and shell code
  /** Replaces all evidence/scenario price lines with this set (empty array clears). */
  setPriceLines(lines: PriceLineSpec[]) {
    this.externalSpecs = lines;
    this.setGroupLines('external', lines);
    this.applyScenario(); // the scenario's own boundary line steps aside when an exact one is supplied
  }

  /**
   * Pane pixel to a stored chart point: pinned to the nearest loaded candle's id plus a fractional offset, so the
   * point stays on the same candle when older history loads or the page reloads. Null outside the data.
   */
  toChartPoint(x: number, y: number): DrawPt | null {
    const bars = this.source?.bars;
    if (!bars?.length) return null;
    // Only the price pane has prices: a point over the RSI pane or the axes is not a chart point.
    const plot = this.chart.plotSize();
    if (y < 0 || y > plot.height || x > plot.width) return null;
    const l = this.logicalAtX(x);
    if (l === null) return null;
    const p = this.chart.yToPrice(y);
    if (!Number.isFinite(p)) return null;
    const k = Math.min(bars.length - 1, Math.max(0, Math.round(l)));
    return { id: bars[k]!.id, o: l - k, p };
  }

  /** Current fractional bar index of a stored point, or null when its candle is not loaded. */
  indexOf(pt: DrawPt): number | null {
    const i = this.source?.indexOf(pt.id);
    return i === undefined ? null : i + pt.o;
  }

  private resolveShape(s: UserShape): ScreenShape | null {
    const r = (pt: DrawPt): UserPt | null => {
      const l = this.indexOf(pt);
      return l === null ? null : { l, p: pt.p };
    };
    if (s.kind === 'pen') {
      const pts: UserPt[] = [];
      for (const q of s.pts) {
        const v = r(q);
        if (!v) return null;
        pts.push(v);
      }
      return { ...s, pts };
    }
    const a = r(s.a);
    if (!a) return null;
    if (s.kind === 'hline') return { ...s, a };
    const b = r(s.b);
    return b ? { ...s, a, b } : null;
  }

  private paintUser() {
    const u = this.userSpec;
    const items = u.items.map((s) => this.resolveShape(s)).filter((s): s is ScreenShape => s !== null);
    const draft = u.draft ? this.resolveShape(u.draft) : null;
    this.userLayer.set(items, draft, u.hover, (p) => p.toFixed(this.precision));
  }

  /** The chart as a PNG (drawings included), with a small brand line at the bottom. */
  async snapshotPng(caption: string): Promise<Blob | null> {
    const shot = this.chart.toCanvas();
    const c = document.createElement('canvas');
    c.width = shot.width;
    c.height = shot.height + 36;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(shot, 0, 0);
    ctx.font = '600 14px Inter, system-ui, sans-serif';
    ctx.fillStyle = C.ink100;
    ctx.fillText('trace', 14, shot.height + 23);
    ctx.fillStyle = C.mark;
    ctx.fillText('.', 14 + ctx.measureText('trace').width, shot.height + 23);
    ctx.font = '12px Inter, system-ui, sans-serif';
    ctx.fillStyle = C.ink400;
    ctx.fillText(caption, 72, shot.height + 23);
    return new Promise((resolve) => c.toBlob((b) => resolve(b), 'image/png'));
  }

  /** Stored chart point to pane pixel (fractional bar offsets allowed). */
  toPixel(at: DrawPt): [number, number] | null {
    const l = this.indexOf(at);
    if (l === null) return null;
    const x = this.xOfLogical(l);
    const y = this.chart.priceToY(at.p);
    return x === null || !Number.isFinite(y) ? null : [x, y];
  }

  /** Echoes (by candle id), re-resolved whenever indexes move. */
  setEchoes(spec: EchoSpec | null) {
    this.echoSpec = spec;
    this.paintEchoes();
  }

  private paintEchoes() {
    const e = this.echoSpec;
    const src = this.source;
    const at = (id: string) => src?.indexOf(id);
    const anchor = e ? at(e.nowTo) : undefined;
    const now = e ? at(e.nowFrom) : undefined;
    const anchorBar = anchor === undefined ? undefined : src?.bars[anchor];
    if (!e || anchor === undefined || now === undefined || !anchorBar) {
      this.echoLayer.set(null);
      return;
    }
    const echoes: EchoDraw['echoes'] = [];
    e.echoes.forEach((x, k) => {
      const a = at(x.fromBarId);
      const b = at(x.toBarId);
      if (a === undefined || b === undefined) return;
      echoes.push({ a, b, ratios: x.ratios, color: ECHO_COLORS[k % ECHO_COLORS.length]!, label: x.label, end: x.end, selected: e.selected === k });
    });
    this.echoLayer.set({ anchor, base: Number(anchorBar.close), now: { a: now, b: anchor }, echoes });
  }

  /** Headless checks: the candle each drawn mark sits on right now (by resolved index). */
  debugResolved(): { ai: string[]; user: string[] } {
    const bars = this.source?.bars ?? [];
    const id = (i: number) => bars[Math.round(i)]?.id ?? `#${Math.round(i)}`;
    const ai = this.annoLayer.current().map((m) => ('a' in m && typeof m.a === 'number' ? `${m.kind}:${id(m.a)}..${id((m as { b: number }).b)}` : 'i' in m ? `${m.kind}:${id(m.i)}` : m.kind));
    const user = this.userSpec.items.map((s) => {
      const r = this.resolveShape(s);
      if (!r) return `${s.kind}:unresolved`;
      const p = r.kind === 'pen' ? r.pts[0]! : r.a;
      return `${s.kind}:${id(p.l)}`;
    });
    return { ai, user };
  }

  /** Shows the latest `n` candles plus `future` empty slots to the right (room for a projection). */
  showLast(n: number, future = 4) {
    const len = this.source?.bars.length ?? 0;
    if (!len) return;
    const to = len - 1 + Math.max(1, future);
    this.animateRange({ from: Math.max(-2, len - n), to }, 600);
  }

  /** The person's drawings (and the stroke in progress). */
  setUserDrawings(items: UserShape[], draft: UserShape | null, hover: string | null) {
    this.userSpec = { items, draft, hover };
    this.paintUser();
  }

  userHit(x: number, y: number): string | null {
    return this.userLayer.hit(x, y);
  }

  formatPrice(p: number): string {
    return p.toFixed(this.precision);
  }

  /** The candle a stored point sits on, or how far past the latest candle it lies (a projection). */
  barOfPt(pt: DrawPt): { bar: Bar; index: number } | { after: number } | { before: true } | null {
    const l = this.indexOf(pt);
    if (l === null) return null;
    const at = this.barAt(l);
    return at && 'bar' in at ? { bar: at.bar, index: Math.round(l) } : at;
  }

  /** Loaded bars (read-only), for descriptions computed by the engine. */
  loadedBars(): readonly Bar[] {
    return this.source?.bars ?? [];
  }

  /** First and last fully or partly visible bar indexes. */
  visibleBars(): { from: number; to: number } | null {
    return this.visibleIndexRange();
  }

  /** The candle at a logical index, or how far past the latest candle it lies (a projection). */
  barAt(l: number): { bar: Bar } | { after: number } | { before: true } | null {
    const bars = this.source?.bars;
    if (!bars?.length) return null;
    const i = Math.round(l);
    if (i < 0) return { before: true };
    if (i >= bars.length) return { after: i - (bars.length - 1) };
    return { bar: bars[i]! };
  }

  /**
   * Gently brings newly drawn AI marks into view: zooms toward the candles they mark (never more than about 2x in
   * one go) and briefly spotlights them. Price-only marks (levels, zones) need no move.
   */
  frameAi(d: AiDrawingSpec) {
    const src = this.source;
    if (!src?.bars.length) return;
    const at = (id: string): number | undefined => {
      const i = src.indexOf(id);
      if (i !== undefined) return i;
      const m = /^(.*)\+(\d+)$/.exec(id);
      const base = m ? src.indexOf(m[1]!) : undefined;
      return base === undefined ? undefined : base + Number(m![2]);
    };
    const ids: string[] = [];
    for (const t of d.trends) ids.push(t.fromBarId, t.toBarId);
    for (const m of d.marks) {
      if (m.kind === 'zone') continue;
      if (m.kind === 'path') ids.push(...m.points.map((p) => p.barId));
      else if ('barId' in m) ids.push(m.barId, ...(m.toBarId ? [m.toBarId] : []));
      else ids.push(m.fromBarId, m.toBarId);
    }
    const idx = ids.map(at).filter((i): i is number => i !== undefined);
    if (!idx.length) return;
    const lo = Math.min(...idx);
    const hi = Math.max(...idx);
    const r = this.logicalRange();
    if (!r) return;
    const width = r.to - r.from;
    const span = Math.max(hi - lo, 1);
    const inView = lo >= r.from + 1 && hi <= r.to - 1;
    if (!inView || span < width * 0.2) {
      const w = Math.min(Math.max(span * 2.6, 36, width / 2.2), Math.max(width, span * 1.5));
      const mid = (lo + hi) / 2;
      let from = mid - w / 2;
      let to = mid + w / 2;
      const maxTo = Math.max(src.bars.length + 2, hi + 4);
      if (to > maxTo) {
        from -= to - maxTo;
        to = maxTo;
      }
      this.animateRange({ from, to }, 800);
    }
    if (!reducedMotion()) this.annoLayer.spotlight(lo, hi);
  }

  /** Shows Ask Trace's drawings (null clears them). */
  setAiDrawings(d: AiDrawingSpec | null) {
    this.lines.ai = (d?.lines ?? []).map((l, k) => ({ id: `ai-${k}`, price: l.price, title: l.title, color: toneColor(l.tone), width: 2, dash: true }));
    this.applyLines();
    this.aiSpec = d;
    this.paintAi();
  }

  /** Resolves the AI's marks (by candle id) to the current indexes; re-run whenever indexes move. */
  private paintAi() {
    const d = this.aiSpec;
    const src = this.source;
    // "<id>+N" is N candles after that one: a projection past the latest candle.
    const at = (id: string): number | undefined => {
      const i = src?.indexOf(id);
      if (i !== undefined) return i;
      const m = /^(.*)\+(\d+)$/.exec(id);
      const base = m ? src?.indexOf(m[1]!) : undefined;
      return base === undefined ? undefined : base + Number(m![2]);
    };
    const real = (i: number) => (src ? Math.min(i, src.bars.length - 1) : i);
    const out: Annotation[] = [];
    for (const tr of d?.trends ?? []) {
      const a = at(tr.fromBarId);
      const b = at(tr.toBarId);
      if (a === undefined || b === undefined || a === b) continue;
      out.push({ kind: 'trend', a, pa: tr.fromPrice, b, pb: tr.toPrice, tone: 'level', label: tr.title, key: JSON.stringify(tr) });
    }
    for (const m of d?.marks ?? []) {
      if (m.kind === 'zone') {
        out.push({ kind: 'zone', low: m.low, high: m.high, tone: m.tone, label: m.label, key: JSON.stringify(m) });
        continue;
      }
      if (!src) continue;
      if (m.kind === 'path') {
        const pts = m.points.flatMap((q) => {
          const i = at(q.barId);
          return i === undefined ? [] : [{ i, price: q.price }];
        });
        if (pts.length >= 2) out.push({ kind: 'path', pts, tone: m.tone, label: m.label, key: JSON.stringify(m) });
        continue;
      }
      if (!('barId' in m)) {
        const a = at(m.fromBarId);
        const b = at(m.toBarId);
        if (a === undefined || b === undefined) continue;
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        if (m.kind === 'highlight') out.push({ kind: 'highlight', a: lo, b: hi, tone: m.tone, label: m.label, key: JSON.stringify(m) });
        else if (m.low !== null && m.high !== null) out.push({ kind: 'box', a: lo, b: hi, low: m.low, high: m.high, tone: m.tone, label: m.label, key: JSON.stringify(m) });
        continue;
      }
      const i = at(m.barId);
      if (i === undefined) continue;
      const bar = src.bars[real(i)]!;
      if (m.kind === 'circle') {
        const j = m.toBarId ? at(m.toBarId) : undefined;
        const [a, b] = j === undefined ? [i, i] : i <= j ? [i, j] : [j, i];
        let top = m.high ?? m.price ?? Number.NEGATIVE_INFINITY;
        let bottom = m.low ?? m.price ?? Number.POSITIVE_INFINITY;
        if (m.high === undefined && m.price === null) {
          for (let k = real(a); k <= real(b); k++) {
            top = Math.max(top, Number(src.bars[k]!.high));
            bottom = Math.min(bottom, Number(src.bars[k]!.low));
          }
        }
        out.push({ kind: 'circle', a, b, top, bottom, tone: m.tone, label: m.label, key: JSON.stringify(m) });
      } else if (m.kind === 'arrow') out.push({ kind: 'arrow', i: real(i), price: m.price ?? Number(m.up ? bar.low : bar.high), up: m.up ?? true, tone: m.tone, label: m.label, key: JSON.stringify(m) });
      else out.push({ kind: 'text', i: real(i), price: m.price ?? Number(bar.high), tone: m.tone, label: m.label, key: JSON.stringify(m) });
    }
    this.annoLayer.set(out);
  }

  /** Shows or clears the hypothetical next-close overlay. */
  setScenario(s: ScenarioOverlay | null) {
    this.scenario = s;
    if (!s && this.drag) this.endDrag(false);
    this.applyScenario();
  }

  /** Called with the chart price while the person drags the hypothetical next-close handle (and once on release with done=true). */
  onScenarioDrag(fn: ((price: number, done: boolean) => void) | null) {
    if (!fn && this.drag) this.endDrag(false);
    this.dragFn = fn;
  }

  /** Live rendering metrics for the performance HUD. */
  perfStats(): PerfStats {
    const s = this.perf.snapshot(performance.now());
    return {
      fps: s.fps,
      ticksPerSec: s.ticksPerSec,
      paintsPerSec: s.paintsPerSec,
      lastPaintMs: s.lastFlushMs,
      p95PaintMs: s.p95FlushMs ?? 0,
      tickToPaintMs: s.latencyP50Ms ?? 0,
      bars: this.source?.bars.length ?? 0,
      latencyP50Ms: s.latencyP50Ms,
      latencyP95Ms: s.latencyP95Ms,
      ticksPerPaint: s.ticksPerPaint,
      timeToFirstCandleMs: s.timeToFirstCandleMs,
      extremesChecked: s.extremesChecked,
      extremesMismatched: s.extremesMismatched,
      indicatorMs: this.indicators.slowestRecentMs(),
    };
  }

  /**
   * Draws one evidence item on the chart: glides to t−1..t with context, shades the bars that decide it, marks t
   * with an event line and draws each price operand at its exact value. One focus at a time.
   */
  focusEvidence(e: EvidenceFocusInput) {
    this.focus = e;
    this.setGroupLines('focus', evidenceLines(e));
    const idx = this.applyFocusLayer();
    if (idx) {
      const lo = Math.min(...idx.bars);
      const hi = Math.max(...idx.bars);
      const width = Math.min(Math.max(32, hi - lo + 1 + 16), 600);
      const mid = (lo + hi) / 2;
      this.animateRange({ from: mid - width / 2, to: mid + width / 2 });
    }
    this.emitFocus();
  }

  clearFocus() {
    if (!this.focus) return;
    this.focus = null;
    this.focusLayer.set(null);
    this.setGroupLines('focus', []);
    this.emitFocus();
  }

  onFocusChange(fn: (f: FocusInfo | null) => void): () => void {
    this.focusListeners.add(fn);
    fn(this.focus ? focusPill(this.focus) : null);
    return () => this.focusListeners.delete(fn);
  }

  /** Legend for the hovered bar, or the latest one. Called at most once per pointer move and ~10 times/s for live data. */
  onLegend(fn: (s: LegendState | null) => void): () => void {
    this.legendListeners.add(fn);
    fn(this.legendState());
    return () => this.legendListeners.delete(fn);
  }

  // ------------------------------------------------------------------ data flow
  /**
   * A live tick on the forming bar goes to the chart as soon as it arrives: the chart coalesces any number of updates
   * into one paint per frame. Everything derived (indicator maths, legend, overlays) is batched to one frame callback;
   * structural changes (resets, older history) wait for it too.
   */
  private queue(c: MarketChange) {
    const now = performance.now();
    if (c.kind === 'update') this.perf.tick(now);
    if (c.kind === 'update' && c.tailOnly && this.source && this.pending.length === 0) {
      const from = this.applyCandles(c.ids, now);
      if (from < this.tailFrom) this.tailFrom = from;
      this.perf.applied([now], performance.now() - now);
      exchangeApplied(this.source?.seriesKey);
    } else {
      this.pending.push(c);
      this.pendingTimes.push(now);
    }
    this.requestFrame();
  }

  private requestFrame() {
    if (!this.frame) this.frame = requestAnimationFrame(this.flush);
  }

  private flush = () => {
    this.frame = 0;
    const t0 = performance.now();
    const changes = this.pending;
    const times = this.pendingTimes;
    let tailFrom = this.tailFrom;
    this.pending = [];
    this.pendingTimes = [];
    this.tailFrom = Infinity;
    if (this.source && changes.length) {
      const prepended = changes.reduce((n, c) => n + (c.kind === 'prepend' ? c.count : 0), 0);
      const structural = changes.some((c) => c.kind === 'reset' || (c.kind === 'update' && !c.tailOnly));
      const ids = changes.flatMap((c) => (c.kind === 'update' ? c.ids : []));
      if (prepended || structural) {
        // The chart keeps what is on screen in place by itself (it places candles by time, not by index).
        this.repaintAll({ prepended: structural ? 0 : prepended });
        if (structural) tailFrom = Infinity; // the reset recomputes everything
        else {
          // Ticks applied before the history arrived moved by `prepended`; ticks queued behind it use new indexes.
          if (tailFrom !== Infinity) tailFrom += prepended;
          for (const id of ids) tailFrom = Math.min(tailFrom, this.source.indexOf(id) ?? Infinity);
          if (ids.length) this.applyCandles(ids, t0);
        }
        if (prepended && this.tweenPlan) {
          const t = this.tweenPlan;
          this.tweenPlan = { start: { from: t.start.from + prepended, to: t.start.to + prepended }, target: { from: t.target.from + prepended, to: t.target.to + prepended } };
        }
      } else {
        tailFrom = Math.min(tailFrom, this.applyCandles(ids, t0));
      }
      this.perf.applied(times, performance.now() - t0);
      exchangeApplied(this.source?.seriesKey);
      this.requestLegend(false);
    }
    if (tailFrom !== Infinity && this.source) {
      this.indicators.tail(tailFrom);
      // A new bar can move the scenario slot or reveal the focused endpoint.
      if (this.focus || this.scenario) {
        this.applyFocusLayer();
        this.applyScenario();
      }
      this.requestLegend(false);
    }
    if (this.indicators.paint()) this.requestLegend(false);
  };

  /** Sends these bars to the chart; returns the lowest index touched (Infinity if none). */
  private applyCandles(ids: readonly string[], now: number): number {
    const src = this.source!;
    const bars = src.bars;
    const idxs = [...new Set(ids)].map((id) => src.indexOf(id)).filter((i): i is number => i !== undefined).sort((a, b) => a - b);
    const checking = this.perf.isActive(now);
    for (const i of idxs) {
      const bar = bars[i]!;
      if (checking) this.perf.observe(bar.id, bar.high, bar.low, bar.quality.reconciliation === 'provider_reconciled');
      this.times[i] = ms(bar);
      this.chart.update(toChartBar(bar));
      if (checking) this.perf.checkPainted(bar.id, bar.high, bar.low);
    }
    return idxs[0] ?? Infinity;
  }

  private repaintAll(opts: { prepended?: number; sourceChanged?: boolean } = {}) {
    const bars = this.source?.bars ?? [];
    this.times = bars.map(ms);
    this.updatePrecision(bars);
    if (opts.prepended && !opts.sourceChanged) this.chart.prependHistory(bars.slice(0, opts.prepended).map(toChartBar));
    else {
      this.intervalMs = inferInterval(bars);
      this.chart.setData(bars.map(toChartBar), { interval: this.intervalMs, symbol: this.info.symbol, continuous: this.info.continuous, keepView: !opts.sourceChanged });
      this.chart.setStatus(bars.length ? 'live' : 'offline');
    }
    if (bars.length) this.perf.expectFirstCandle();
    this.indicators.reset(opts);
    this.paintMarkers();
    this.paintHighlight();
    this.applyFocusLayer();
    this.applyScenario();
    // Indexes may have moved (older history prepended, a reset, another source): re-pin every drawing.
    this.paintAi();
    this.paintUser();
    this.paintEchoes();
    this.requestLegend(false);
  }

  private updatePrecision(bars: readonly Bar[]) {
    if (!bars.length) return;
    const p = quoteDecimals(bars);
    if (p === this.precision) return;
    this.precision = p;
    this.chart.setOptions({ precision: p });
    this.indicators.setPriceFormat(p);
  }

  private paintMarkers() {
    if (!this.source) return this.chart.setMarkers([]);
    const list: Marker[] = [];
    for (const m of this.matchMarkers) {
      const i = this.source.indexOf(m.barId);
      if (i === undefined) continue;
      const selected = m.barId === this.selectedBarId;
      list.push({ time: ms(this.source.bars[i]!), position: m.direction === 'up' ? 'below' : 'above', color: selected ? '#ffffff' : C.mark });
    }
    list.sort((a, b) => a.time - b.time);
    this.chart.setMarkers(list);
  }

  private paintHighlight() {
    const src = this.source;
    if (!src) {
      this.highlightIdx = [];
      this.chart.invalidate();
      return;
    }
    const focus = new Set(this.highlightIds.focus);
    const ids = [...new Set([...this.highlightIds.window, ...this.highlightIds.focus])];
    this.highlightIdx = ids
      .map((id) => [src.indexOf(id), focus.has(id)] as const)
      .filter((x): x is readonly [number, boolean] => x[0] !== undefined)
      .map(([i, s]) => [i, s] as [number, boolean])
      .sort((a, b) => a[0] - b[0]);
    this.chart.invalidate();
  }

  // ------------------------------------------------------------------ price lines
  private setGroupLines(group: LineGroup, specs: LineDef[]) {
    this.lines[group] = specs.map((s) => {
      const dashedByTone = s.tone === 'boundary' || s.tone === 'assumed';
      const style = s.style ?? ((s.dashed ?? dashedByTone) ? LineStyle.Dashed : LineStyle.Solid);
      return { id: s.id, price: s.price, title: s.title, color: TONE_COLOR[s.tone], width: 1, dash: style !== LineStyle.Solid };
    });
    this.applyLines();
  }

  /** Every labelled price line (evidence, scenario boundary, AI levels) as chart shapes. */
  private applyLines() {
    const shapes: Shape[] = [];
    for (const g of ['external', 'focus', 'scenario', 'ai'] as const)
      for (const l of this.lines[g]) if (Number.isFinite(l.price)) shapes.push({ kind: 'hline', id: `${g}:${l.id}`, price: l.price, color: l.color, label: l.title || undefined, dash: l.dash, width: l.width });
    this.chart.setShapes(shapes);
  }

  // ------------------------------------------------------------------ evidence focus
  /** Re-resolves the focused bars against the current bars (indexes move when history is prepended). */
  private applyFocusLayer(): { bars: number[] } | null {
    const e = this.focus;
    const src = this.source;
    if (!e || !src) {
      this.focusLayer.set(null);
      return null;
    }
    const resolved = focusBars(e, (id) => src.indexOf(id), (i) => src.bars[i]);
    if (!resolved) {
      this.focusLayer.set(null);
      return null;
    }
    this.focusLayer.set({ barIndexes: resolved.bars, eventIndex: resolved.event, eventLabel: resolved.label });
    return resolved;
  }

  private emitFocus() {
    const info = this.focus ? focusPill(this.focus) : null;
    for (const fn of this.focusListeners) fn(info);
  }

  private animateRange(target: { from: number; to: number }, duration = 320) {
    cancelAnimationFrame(this.tween);
    this.tween = 0;
    this.tweenPlan = null;
    const start = this.logicalRange();
    if (!start || reducedMotion()) {
      this.setLogicalRange(target);
      return;
    }
    this.tweenPlan = { start: { from: start.from, to: start.to }, target };
    const t0 = performance.now();
    const step = (now: number) => {
      const plan = this.tweenPlan;
      if (!plan) return;
      const k = Math.min(1, (now - t0) / duration);
      const ease = duration > 400 ? (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2) : 1 - (1 - k) ** 3;
      const { start: a, target: b } = plan;
      this.setLogicalRange({ from: a.from + (b.from - a.from) * ease, to: a.to + (b.to - a.to) * ease });
      this.tween = k < 1 ? requestAnimationFrame(step) : 0;
      if (k >= 1) this.tweenPlan = null;
    };
    this.tween = requestAnimationFrame(step);
  }

  private cancelTween = () => {
    this.tweenPlan = null;
    if (!this.tween) return;
    cancelAnimationFrame(this.tween);
    this.tween = 0;
  };

  // ------------------------------------------------------------------ hypothetical next close
  private applyScenario() {
    const s = this.scenario;
    const src = this.source;
    const ai = s && src ? src.indexOf(s.anchorBarId) : undefined;
    if (!s || !src || ai === undefined) {
      this.chart.removeLine('scenario-point');
      this.scenarioLayer.set(null);
      this.setGroupLines('scenario', []);
      return;
    }
    const anchor = src.bars[ai]!;
    const next = src.bars[ai + 1];
    const assumed = this.drag ? this.drag.price : s.assumed;
    // An invisible one-point line keeps the hypothetical price inside the auto-scaled range. The candles never see it.
    const at = next ? ms(next) : ms(anchor) + this.intervalMs;
    if (assumed === null) this.chart.removeLine('scenario-point');
    else this.chart.setLine('scenario-point', [{ time: at, value: assumed }], { color: 'rgba(0,0,0,0)', width: 0 });
    const label = `Hypothetical · next completed bar${s.position && !this.drag ? ` · ${SCENARIO_POSITION[s.position]}` : ''}`;
    this.scenarioLayer.set({ index: ai + 1, anchorClose: Number(anchor.close), assumed, label, dragging: !!this.drag });
    const exactBoundarySupplied = this.externalSpecs.some((l) => l.tone === 'boundary');
    this.setGroupLines('scenario', s.boundary !== null && !exactBoundarySupplied ? [{ id: 'scenario-boundary', price: s.boundary, title: 'Boundary', tone: 'boundary' }] : []);
  }

  private panePoint(ev: PointerEvent): { x: number; y: number } | null {
    const r = this.el.getBoundingClientRect();
    const { width, height } = this.chart.plotSize();
    const x = ev.clientX - r.left;
    const y = ev.clientY - r.top;
    return x < 0 || y < 0 || x > width || y > height ? null : { x, y };
  }

  private onPointerDown = (ev: PointerEvent) => {
    this.cancelTween();
    if (!this.dragFn || !this.scenario || this.drag || ev.button !== 0) return;
    const p = this.panePoint(ev);
    if (!p || !this.scenarioLayer.isNearHandle(p.x, p.y)) return;
    // Stopping pointerdown here (capture phase) keeps the chart from starting a pan; pan and zoom stay off while dragging.
    ev.preventDefault();
    ev.stopPropagation();
    this.chart.setInteraction({ pan: false, zoom: false });
    this.el.setPointerCapture(ev.pointerId);
    this.drag = { pointerId: ev.pointerId, start: this.scenario.assumed, price: this.scenario.assumed, notify: 0 };
    this.el.addEventListener('pointermove', this.onPointerMove);
    this.el.addEventListener('pointerup', this.onPointerUp);
    this.el.addEventListener('pointercancel', this.onPointerCancel);
    this.el.addEventListener('touchmove', this.preventTouch, { passive: false });
    window.addEventListener('keydown', this.onDragKey, true);
    this.applyScenario();
  };

  private onPointerMove = (ev: PointerEvent) => {
    const d = this.drag;
    if (!d || ev.pointerId !== d.pointerId) return;
    const p = this.panePoint(ev);
    const raw = p ? this.chart.yToPrice(p.y) : null;
    if (raw === null || !Number.isFinite(raw)) return;
    d.price = Number(raw.toFixed(this.precision));
    this.applyScenario();
    // One callback per frame at most: the analysis preview runs on every call.
    if (!d.notify) {
      d.notify = requestAnimationFrame(() => {
        d.notify = 0;
        if (this.drag === d && d.price !== null) this.dragFn?.(d.price, false);
      });
    }
  };

  private onPointerUp = (ev: PointerEvent) => {
    if (this.drag && ev.pointerId === this.drag.pointerId) this.endDrag(true);
  };
  private onPointerCancel = () => this.endDrag(false, true);
  private preventTouch = (ev: TouchEvent) => ev.preventDefault();
  private onDragKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    this.endDrag(false, true);
  };

  /** Ends a drag. `commit` reports the dragged price; otherwise `restore` reports the starting price back. */
  private endDrag(commit: boolean, restore = false) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    cancelAnimationFrame(d.notify);
    if (!this.chart.destroyed) this.chart.setInteraction({ pan: true, zoom: true });
    if (this.el.hasPointerCapture(d.pointerId)) this.el.releasePointerCapture(d.pointerId);
    this.el.removeEventListener('pointermove', this.onPointerMove);
    this.el.removeEventListener('pointerup', this.onPointerUp);
    this.el.removeEventListener('pointercancel', this.onPointerCancel);
    this.el.removeEventListener('touchmove', this.preventTouch);
    window.removeEventListener('keydown', this.onDragKey, true);
    const price = commit ? d.price : restore ? d.start : null;
    if (price !== null) this.dragFn?.(price, true);
    if (!this.chart.destroyed) this.applyScenario();
  }

  // ------------------------------------------------------------------ legend
  private handleCrosshair(time: number | null, onBar: boolean) {
    const next = time !== null && onBar ? time : null;
    if (next === this.hoverTime) return;
    this.hoverTime = next;
    this.requestLegend(true);
  }

  private legendState(): LegendState | null {
    const bars = this.source?.bars ?? [];
    if (!bars.length) return null;
    const at = this.hoverTime === null ? null : this.indexOfTime(this.hoverTime);
    const hovered = at !== null && at < bars.length;
    const i = hovered ? at : bars.length - 1;
    return legendFor(bars, i, hovered, this.indicators.legendAt(i));
  }

  /** Pointer moves update at once; live data at most ten times a second (nobody reads faster, and it saves work). */
  private requestLegend(urgent: boolean) {
    if (!this.legendListeners.size) return;
    if (urgent) {
      window.clearTimeout(this.legendTimer);
      this.legendTimer = 0;
      this.emitLegend();
      return;
    }
    if (!this.legendTimer) {
      this.legendTimer = window.setTimeout(() => {
        this.legendTimer = 0;
        this.emitLegend();
      }, 100);
    }
  }

  private emitLegend() {
    const s = this.legendState();
    for (const fn of this.legendListeners) fn(s);
  }

  private handleRange() {
    const bars = this.source?.bars;
    const r = this.logicalRange();
    if (!r || !bars?.length) return;
    this.onViewport({ atLatest: this.chart.isFollowing() || r.to >= bars.length - 2, fromIndex: Math.max(0, Math.ceil(r.from)), toIndex: Math.min(bars.length - 1, Math.floor(r.to)) });
  }
}
