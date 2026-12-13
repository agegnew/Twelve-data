// ChartModel: the whole chart as data. It owns the candle store, the scales, the panes, overlays and interaction
// state, and turns them into two display lists per frame: the base layer (grid, candles, indicators, annotations,
// axes) and the overlay (crosshair, legend, status, selection). It never touches the DOM; render/ and input/ do.
//
// Slots. The x axis counts candle slots. With gaps "shown" (markets that never close, like crypto) a slot is a
// fixed span of time, so a missing minute is a visible hole. With gaps "collapsed" (stocks, FX) a slot is one
// candle and closures take no space. Either way slots never renumber when older history arrives, which is why
// the view and anchored drawings stay still while history loads.
import { bollinger, ema, type EchoOptions, type EchoResult, findEchoes, rangeStats, type RangeStats, rsi, sma } from './analytics.ts';
import { formatCompact, formatDuration, formatPct, formatPrice } from './format.ts';
import { aggregate, bucketStart, formatInterval, parseInterval } from './interval.ts';
import { decimalsOfData, PriceScale } from './priceScale.ts';
import { type MeasureText, Painter, type Prim } from './scene.ts';
import { BarSeries } from './series.ts';
import { DARK, LIGHT, type Theme } from './theme.ts';
import { TimeScale } from './timeScale.ts';
import { formatCrosshair, type TimeZoneMode, timeTicks } from './timeTicks.ts';
import type { Bar, DataQuality, FeedStatus, LinePoint, Point, Tick, UpdateResult } from './types.ts';

// ------------------------------------------------------------------------------------------------ public shapes

export interface ChartOptions {
  theme?: 'dark' | 'light' | Partial<Theme>;
  timeZone?: TimeZoneMode;
  /** Volume histogram at the bottom of the price pane (when the data has volume). */
  volume?: boolean;
  /** Big faint label behind the candles; defaults to "SYMBOL · 5m". Null hides it. */
  watermark?: string | null;
  /** Price decimals, or 'auto' from the data. */
  precision?: number | 'auto';
  /** Empty candle slots kept right of the newest candle. */
  rightMargin?: number;
  /** 'show' leaves missing intervals as visible holes, 'collapse' packs candles; 'auto' shows for continuous markets. */
  gaps?: 'auto' | 'show' | 'collapse';
  /** A live feed with no event for this long is marked stale. */
  staleAfterMs?: number;
  /** OHLC legend in the top-left corner (a host with its own legend turns it off). */
  legend?: boolean;
  /** Feed state and data-quality notes in the top-right corner. */
  status?: boolean;
}

export interface DataOptions {
  interval: string | number;
  symbol?: string;
  /** Markets that never close (crypto). Default true. */
  continuous?: boolean;
  /** Keep the time under the right edge where it is (timeframe change), instead of jumping to the latest candle. */
  keepView?: boolean;
}

export type Shape =
  | { kind: 'hline'; id: string; price: number; color?: string; label?: string; dash?: boolean; width?: number }
  | { kind: 'vline'; id: string; time: number; color?: string; label?: string }
  | { kind: 'zone'; id: string; from: number; to: number; color?: string; label?: string }
  | { kind: 'trend'; id: string; a: Point; b: Point; color?: string; label?: string; extend?: boolean; width?: number }
  | { kind: 'box'; id: string; a: Point; b: Point; color?: string; label?: string }
  | { kind: 'ellipse'; id: string; a: Point; b: Point; color?: string; label?: string }
  | { kind: 'arrow'; id: string; at: Point; dir: 'up' | 'down'; color?: string; label?: string }
  | { kind: 'text'; id: string; at: Point; text: string; color?: string }
  | { kind: 'path'; id: string; points: Point[]; color?: string; dash?: boolean; label?: string };

export interface Marker {
  time: number;
  position: 'above' | 'below';
  color?: string;
  text?: string;
}

export interface LineStyle {
  pane?: string;
  color?: string;
  width?: number;
  style?: 'solid' | 'dashed' | 'dotted';
  kind?: 'line' | 'histogram';
  label?: string;
  /** Show the latest value on the price axis. */
  priceLabel?: boolean;
}

export type IndicatorSpec =
  | { type: 'sma' | 'ema'; period: number; color?: string }
  | { type: 'bb'; period: number; k?: number; color?: string }
  | { type: 'rsi'; period?: number; color?: string };

export interface PaneSpec {
  id: string;
  /** Share of the plot height (0.1–0.5). */
  height?: number;
  min?: number;
  max?: number;
  guides?: number[];
  label?: string;
}

/** What the crosshair points at: the candle under it, the price at the pointer, and where on screen. */
export interface CrosshairInfo {
  x: number;
  y: number;
  time: number;
  price: number;
  pane: string;
  bar: Bar | null;
  index: number;
}

/** Plug-in layers draw with the same primitives as the core. */
export interface ViewApi {
  xOfTime(t: number): number;
  yOfPrice(p: number, pane?: string): number;
  timeAtX(x: number): number;
  priceAtY(y: number, pane?: string): number;
  spacing: number;
  paneRect(id?: string): Rect;
  theme: Theme;
  bars: readonly Bar[];
  intervalMs: number;
}
export interface Layer {
  id: string;
  /** 'below' draws under the candles, 'above' over them, 'axes' over the axes (labels on the scales), 'overlay' with
   *  the crosshair (every pointer move). */
  z: 'below' | 'above' | 'axes' | 'overlay';
  draw(p: Painter, v: ViewApi): void;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PaneState {
  id: string;
  ratio: number;
  scale: PriceScale;
  spec: PaneSpec | null;
  rect: Rect;
}

interface LineState {
  style: LineStyle;
  points: LinePoint[];
}

const TIME_AXIS_H = 26;
const MIN_AXIS_W = 58;
const DASH: Record<string, number[] | undefined> = { solid: undefined, dashed: [6, 4], dotted: [2, 3] };
const INDICATOR_COLORS = ['#f2b44f', '#8fb7ff', '#d68cff', '#5fd0c5', '#ff9f7a'];

// ------------------------------------------------------------------------------------------------ model

export class ChartModel {
  theme: Theme;
  tz: TimeZoneMode;
  readonly time = new TimeScale();
  panes: PaneState[] = [{ id: 'main', ratio: 1, scale: new PriceScale(), spec: null, rect: { x: 0, y: 0, w: 0, h: 0 } }];

  /** Raw data at the resolution it arrived in, and the series on screen (the same object unless aggregated). */
  base: BarSeries | null = null;
  view: BarSeries | null = null;
  symbol = '';
  gapMode: 'show' | 'collapse' = 'show';
  /** What the host reported about its feed; null until it does (then the status is inferred from updates). */
  status: FeedStatus | null = null;
  statusDetail = '';

  width = 0;
  height = 0;
  axisW = MIN_AXIS_W;
  decimals = 2;

  hover: { x: number; y: number } | null = null;
  selection: { a: number; b: number } | null = null;
  shapes: Shape[] = [];
  markers: Marker[] = [];
  layers: Layer[] = [];

  private readonly opts: Required<Omit<ChartOptions, 'theme' | 'watermark'>> & { watermark: string | null | undefined };
  private readonly lines = new Map<string, LineState>();
  private readonly indicators = new Map<string, IndicatorSpec>();
  private indicatorRev = -1;
  private indicatorLines = new Map<string, LineState>();
  private echoOpts: EchoOptions | null = null;
  private echo: EchoResult | null = null;
  private echoRev = -1;
  /** Slot origin: the time of the bar that is slot 0 ("show" mode uses it as time zero). */
  private anchorTime = 0;
  private anchorIndex = 0;
  private anchorRev = -1;
  private nextId = 1;
  // Reused typed buffers for batched candles and volume (no per-frame allocation).
  private buf = { n: 0, x: new Float64Array(0), o: new Float64Array(0), h: new Float64Array(0), l: new Float64Array(0), c: new Float64Array(0), vy: new Float64Array(0), vc: new Uint8Array(0) };

  constructor(
    options: ChartOptions,
    private readonly measure: MeasureText,
  ) {
    this.theme = resolveTheme(options.theme);
    this.tz = options.timeZone ?? 'local';
    this.opts = {
      timeZone: this.tz,
      volume: options.volume ?? true,
      watermark: options.watermark,
      precision: options.precision ?? 'auto',
      rightMargin: options.rightMargin ?? 5,
      gaps: options.gaps ?? 'auto',
      staleAfterMs: options.staleAfterMs ?? 15_000,
      legend: options.legend ?? true,
      status: options.status ?? true,
    };
    this.time.rightMargin = this.opts.rightMargin;
  }

  setOptions(o: ChartOptions): void {
    if (o.theme !== undefined) this.theme = resolveTheme(o.theme);
    if (o.timeZone) this.tz = this.opts.timeZone = o.timeZone;
    if (o.volume !== undefined) this.opts.volume = o.volume;
    if (o.watermark !== undefined) this.opts.watermark = o.watermark;
    if (o.precision !== undefined) this.opts.precision = o.precision;
    if (o.staleAfterMs !== undefined) this.opts.staleAfterMs = o.staleAfterMs;
    if (o.legend !== undefined) this.opts.legend = o.legend;
    if (o.status !== undefined) this.opts.status = o.status;
    if (o.rightMargin !== undefined) this.time.rightMargin = this.opts.rightMargin = o.rightMargin;
    if (o.gaps !== undefined) {
      this.opts.gaps = o.gaps;
      this.resolveGapMode();
    }
  }

  // ---------------------------------------------------------------------------------------------- data in

  setData(bars: readonly Bar[], d: DataOptions): { accepted: number; duplicates: number; rejected: number } {
    const intervalMs = parseInterval(d.interval);
    const keep = d.keepView ? this.rightEdgeTime() : null;
    const follow = this.time.follow;
    this.symbol = d.symbol ?? this.symbol;
    this.base = new BarSeries({ intervalMs, continuous: d.continuous ?? true });
    const r = this.base.setHistory(bars);
    this.view = this.base;
    this.resetView(keep, follow);
    return r;
  }

  /** Older candles (paging back). Nothing on screen moves. */
  prependHistory(bars: readonly Bar[]): number {
    if (!this.base) return 0;
    const before = this.base.length;
    this.base.merge(bars);
    this.syncView(null);
    return this.base.length - before;
  }

  update(bar: Bar): UpdateResult {
    if (!this.base) return { kind: 'rejected', index: -1, reason: 'empty' };
    const r = this.base.upsert(bar);
    if (r.kind !== 'duplicate' && r.kind !== 'rejected') this.syncView(this.base.bars[r.index]?.time ?? null);
    return r;
  }

  pushTick(t: Tick): UpdateResult {
    if (!this.base) return { kind: 'rejected', index: -1, reason: 'empty' };
    const r = this.base.applyTick(t);
    if (r.kind !== 'duplicate' && r.kind !== 'rejected') this.syncView(this.base.bars[r.index]?.time ?? null);
    return r;
  }

  /** Reconnect backfill: many bars, one redraw, duplicates collapse and gaps fill. */
  merge(bars: readonly Bar[]): Record<UpdateResult['kind'], number> {
    if (!this.base) return { append: 0, update: 0, insert: 0, duplicate: 0, rejected: bars.length };
    const r = this.base.merge(bars);
    this.syncView(null);
    return r;
  }

  /** Switches the candle size by aggregating the raw data. Only coarser than the raw data (no invented detail). */
  setTimeframe(interval: string | number): boolean {
    if (!this.base) return false;
    const ms = parseInterval(interval);
    if (ms < this.base.intervalMs || ms % this.base.intervalMs !== 0) return false;
    const keep = this.rightEdgeTime();
    const follow = this.time.follow;
    if (ms === this.base.intervalMs) this.view = this.base;
    else {
      const v = new BarSeries({ intervalMs: ms, continuous: this.base.continuous });
      v.setHistory(aggregate(this.base.bars, ms));
      this.view = v;
    }
    this.resetView(keep, follow);
    return true;
  }

  get intervalMs(): number {
    return this.view?.intervalMs ?? 60_000;
  }

  quality(): DataQuality {
    return { ...(this.base?.quality ?? { bars: 0, duplicates: 0, outOfOrder: 0, corrections: 0, rejected: 0, missingIntervals: 0, gaps: 0, lastUpdateAt: null }) };
  }

  /** Keeps the aggregated view in step with the raw data: only the bucket that changed is recomputed. */
  private syncView(changedTime: number | null): void {
    const base = this.base!;
    if (this.view && this.view !== base) {
      const v = this.view;
      if (changedTime === null) v.setHistory(aggregate(base.bars, v.intervalMs));
      else {
        const bucket = bucketStart(changedTime, v.intervalMs);
        const i0 = base.lowerBound(bucket);
        const i1 = base.lowerBound(bucket + v.intervalMs);
        const agg = aggregate(base.bars.slice(i0, i1), v.intervalMs);
        if (agg[0]) v.upsert(agg[0]);
      }
    }
    this.afterData();
  }

  private resetView(keepTime: number | null, follow: boolean): void {
    this.resolveGapMode();
    const v = this.view!;
    this.anchorTime = v.first()?.time ?? 0;
    this.anchorRev = -1;
    this.axisW = MIN_AXIS_W;
    this.echoRev = -1;
    this.indicatorRev = -1;
    this.panes[0]!.scale.reset();
    this.decimals = this.autoDecimals();
    const b = this.bounds();
    if (keepTime !== null && !follow && v.length) {
      this.time.rightSlot = this.slotOfTime(keepTime);
      this.time.follow = false;
      this.time.clamp(b);
    } else this.time.scrollToLatest(b);
  }

  private afterData(): void {
    const v = this.view!;
    // Capacity trimming can drop the anchor bar; re-anchor and shift the view by the same amount.
    if (this.gapMode === 'collapse' && v.length && v.indexOf(this.anchorTime) < 0 && this.anchorTime < v.first()!.time) {
      const oldSlotOfFirst = this.slotOfTime(v.first()!.time);
      this.anchorTime = v.first()!.time;
      this.anchorRev = -1;
      this.time.rightSlot -= oldSlotOfFirst;
    }
    this.time.onData(this.bounds());
    if (this.opts.precision === 'auto' && v.length < 3) this.decimals = this.autoDecimals();
  }

  private resolveGapMode(): void {
    const continuous = this.base?.continuous ?? true;
    this.gapMode = this.opts.gaps === 'auto' ? (continuous ? 'show' : 'collapse') : this.opts.gaps;
  }

  private autoDecimals(): number {
    if (typeof this.opts.precision === 'number') return this.opts.precision;
    const bars = this.view?.bars ?? [];
    const sample = bars.slice(-60).flatMap((b) => [b.open, b.close, b.high, b.low]);
    return Math.min(8, Math.max(2, decimalsOfData(sample)));
  }

  // ---------------------------------------------------------------------------------------------- slots

  private refreshAnchor(): void {
    const v = this.view;
    if (!v || this.anchorRev === v.revision) return;
    const i = v.lowerBound(this.anchorTime);
    this.anchorIndex = i;
    this.anchorRev = v.revision;
  }

  slotOfIndex(i: number): number {
    const v = this.view;
    if (!v || !v.length) return 0;
    if (this.gapMode === 'show') return (v.bars[i]!.time - this.anchorTime) / v.intervalMs;
    this.refreshAnchor();
    return i - this.anchorIndex;
  }

  slotOfTime(t: number): number {
    const v = this.view;
    if (!v || !v.length) return 0;
    if (this.gapMode === 'show') return (t - this.anchorTime) / v.intervalMs;
    const n = v.length;
    const i = v.lowerBound(t);
    if (i < n && v.bars[i]!.time === t) return this.slotOfIndex(i);
    if (i >= n) return this.slotOfIndex(n - 1) + (t - v.bars[n - 1]!.time) / v.intervalMs;
    if (i === 0) return this.slotOfIndex(0) - (v.bars[0]!.time - t) / v.intervalMs;
    const a = v.bars[i - 1]!;
    const b = v.bars[i]!;
    // Inside a closure: inside the first interval after `a` it advances normally, the rest of the hole has no width.
    const into = Math.min(1, (t - a.time) / v.intervalMs);
    return this.slotOfIndex(i - 1) + Math.min(into, (t - a.time) / (b.time - a.time));
  }

  timeOfSlot(s: number): number {
    const v = this.view;
    if (!v || !v.length) return 0;
    if (this.gapMode === 'show') return this.anchorTime + s * v.intervalMs;
    this.refreshAnchor();
    const n = v.length;
    const idx = s + this.anchorIndex;
    if (idx <= 0) return v.bars[0]!.time + idx * v.intervalMs;
    if (idx >= n - 1) return v.bars[n - 1]!.time + (idx - (n - 1)) * v.intervalMs;
    const i = Math.floor(idx);
    const f = idx - i;
    return v.bars[i]!.time + f * Math.min(v.intervalMs, v.bars[i + 1]!.time - v.bars[i]!.time);
  }

  /** The candle nearest to slot s, or -1 if s is more than half a slot beyond the data. */
  indexAtSlot(s: number, strict = false): number {
    const v = this.view;
    if (!v || !v.length) return -1;
    let i: number;
    if (this.gapMode === 'show') {
      const t = this.anchorTime + s * v.intervalMs;
      i = v.lowerBound(t);
      if (i >= v.length) i = v.length - 1;
      else if (i > 0 && Math.abs(this.slotOfIndex(i - 1) - s) <= Math.abs(this.slotOfIndex(i) - s)) i--;
    } else {
      this.refreshAnchor();
      i = Math.max(0, Math.min(v.length - 1, Math.round(s + this.anchorIndex)));
    }
    if (strict && Math.abs(this.slotOfIndex(i) - s) > 0.5) return -1;
    return i;
  }

  bounds(): { first: number; last: number } {
    const v = this.view;
    if (!v || !v.length) return { first: 0, last: 0 };
    return { first: this.slotOfIndex(0), last: this.slotOfIndex(v.length - 1) };
  }

  /** First and last candle index on screen (with one candle of slack each side), or null when none. */
  visibleIndices(): [number, number] | null {
    const v = this.view;
    if (!v || !v.length || !this.time.width) return null;
    const { from, to } = this.time.visible();
    let i0: number;
    let i1: number;
    if (this.gapMode === 'show') {
      i0 = Math.max(0, v.lowerBound(this.timeOfSlot(from - 1)) - 1);
      i1 = Math.min(v.length - 1, v.lowerBound(this.timeOfSlot(to + 1)));
    } else {
      this.refreshAnchor();
      i0 = Math.max(0, Math.floor(from - 1 + this.anchorIndex));
      i1 = Math.min(v.length - 1, Math.ceil(to + 1 + this.anchorIndex));
    }
    return i1 >= i0 ? [i0, i1] : null;
  }

  rightEdgeTime(): number | null {
    return this.view?.length ? this.timeOfSlot(this.time.rightSlot) : null;
  }

  // ---------------------------------------------------------------------------------------------- coordinates

  xOfTime(t: number): number {
    return this.time.xOf(this.slotOfTime(t));
  }
  timeAtX(x: number): number {
    return this.timeOfSlot(this.time.slotAt(x));
  }
  pane(id = 'main'): PaneState {
    return this.panes.find((p) => p.id === id) ?? this.panes[0]!;
  }
  paneAt(y: number): PaneState | null {
    return this.panes.find((p) => y >= p.rect.y && y < p.rect.y + p.rect.h) ?? null;
  }
  yOfPrice(p: number, pane = 'main'): number {
    return this.pane(pane).scale.yOf(p);
  }
  priceAtY(y: number, pane = 'main'): number {
    return this.pane(pane).scale.priceAt(y);
  }
  plotWidth(): number {
    return Math.max(0, this.width - this.axisW);
  }

  /** Which part of the chart a point is over (input uses it to pick a gesture). */
  region(x: number, y: number): 'plot' | 'priceAxis' | 'timeAxis' | 'none' {
    if (x < 0 || y < 0 || x > this.width || y > this.height) return 'none';
    if (y >= this.height - TIME_AXIS_H) return x < this.plotWidth() ? 'timeAxis' : 'none';
    return x >= this.plotWidth() ? 'priceAxis' : 'plot';
  }

  view_(): ViewApi {
    return {
      xOfTime: (t) => this.xOfTime(t),
      yOfPrice: (p, pane) => this.yOfPrice(p, pane),
      timeAtX: (x) => this.timeAtX(x),
      priceAtY: (y, pane) => this.priceAtY(y, pane),
      spacing: this.time.spacing,
      paneRect: (id) => ({ ...this.pane(id).rect }),
      theme: this.theme,
      bars: this.view?.bars ?? [],
      intervalMs: this.intervalMs,
    };
  }

  // ---------------------------------------------------------------------------------------------- view commands

  resize(w: number, h: number): void {
    this.width = Math.max(0, w);
    this.height = Math.max(0, h);
    this.axisW = MIN_AXIS_W;
    this.layout();
    this.time.clamp(this.bounds());
  }
  panBy(dx: number): void {
    this.time.panBy(dx, this.bounds());
  }
  zoomAt(factor: number, x: number): void {
    this.time.zoomAt(factor, x, this.bounds());
  }
  fit(): void {
    this.time.fit(this.bounds());
    this.panes.forEach((p) => p.scale.reset());
  }
  scrollToLatest(): void {
    this.time.scrollToLatest(this.bounds());
  }
  /** Shows [from, to] (UTC ms). */
  setVisibleRange(from: number, to: number): void {
    this.time.setRange(this.slotOfTime(from), this.slotOfTime(to), this.bounds());
  }
  visibleRange(): { from: number; to: number } | null {
    if (!this.view?.length) return null;
    const { from, to } = this.time.visible();
    return { from: this.timeOfSlot(from), to: this.timeOfSlot(to) };
  }
  scrollToTime(t: number): void {
    const half = this.time.visibleCount() / 2;
    const s = this.slotOfTime(t);
    this.time.follow = false;
    this.time.rightSlot = s + half;
    this.time.clamp(this.bounds());
  }

  // ---------------------------------------------------------------------------------------------- overlays

  setLine(id: string, points: readonly LinePoint[], style: LineStyle = {}): void {
    const pts = points.filter((p) => Number.isFinite(p.time) && Number.isFinite(p.value)).map((p) => ({ time: p.time, value: p.value }));
    pts.sort((a, b) => a.time - b.time);
    this.lines.set(id, { style, points: pts });
  }
  removeLine(id: string): void {
    this.lines.delete(id);
  }

  addIndicator(spec: IndicatorSpec): string {
    const id = `ind${this.nextId++}`;
    this.indicators.set(id, spec);
    if (spec.type === 'rsi' && !this.panes.some((p) => p.id === `rsi:${id}`)) this.addPane({ id: `rsi:${id}`, height: 0.22, min: 0, max: 100, guides: [30, 70], label: `RSI ${spec.period ?? 14}` });
    this.indicatorRev = -1;
    return id;
  }
  removeIndicator(id: string): void {
    this.indicators.delete(id);
    this.removePane(`rsi:${id}`);
    this.indicatorRev = -1;
  }
  listIndicators(): Array<{ id: string } & IndicatorSpec> {
    return [...this.indicators].map(([id, s]) => ({ id, ...s }));
  }

  addPane(spec: PaneSpec): void {
    if (this.panes.some((p) => p.id === spec.id)) return;
    const scale = new PriceScale();
    if (spec.min !== undefined && spec.max !== undefined) scale.fixed = { min: spec.min, max: spec.max };
    scale.marginTop = 0.12;
    scale.marginBottom = 0.12;
    this.panes.push({ id: spec.id, ratio: Math.min(0.5, Math.max(0.1, spec.height ?? 0.22)), scale, spec, rect: { x: 0, y: 0, w: 0, h: 0 } });
    this.layout();
  }
  removePane(id: string): void {
    if (id === 'main') return;
    this.panes = this.panes.filter((p) => p.id !== id);
    for (const [k, l] of this.lines) if (l.style.pane === id) this.lines.delete(k);
    this.layout();
  }

  showEchoes(opts: EchoOptions | null): EchoResult | null {
    this.echoOpts = opts;
    this.echoRev = -1;
    this.echo = null;
    this.time.rightMargin = opts ? Math.max(this.opts.rightMargin, (opts.horizon ?? 20) + 3) : this.opts.rightMargin;
    if (this.time.follow) this.time.scrollToLatest(this.bounds());
    return this.echoes();
  }
  echoes(): EchoResult | null {
    const v = this.view;
    if (!this.echoOpts || !v) return null;
    if (this.echoRev !== v.revision) {
      this.echo = findEchoes(v.bars.map((b) => b.close), this.echoOpts);
      this.echoRev = v.revision;
    }
    return this.echo;
  }

  setSelection(a: number | null, b?: number): void {
    this.selection = a === null ? null : { a, b: b ?? a };
  }
  selectionStats(): RangeStats | null {
    const v = this.view;
    if (!this.selection || !v?.length) return null;
    const t0 = Math.min(this.selection.a, this.selection.b);
    const t1 = Math.max(this.selection.a, this.selection.b);
    const i0 = v.lowerBound(t0);
    let i1 = v.lowerBound(t1);
    if (i1 >= v.length || v.bars[i1]!.time > t1) i1--;
    if (i1 < i0) return null;
    return rangeStats(v.bars, i0, i1, (i) => v.missingBefore(i));
  }

  crosshair(): CrosshairInfo | null {
    if (!this.hover || !this.view?.length) return null;
    const { x, y } = this.hover;
    const pane = this.paneAt(y) ?? this.panes[0]!;
    const s = this.time.slotAt(x);
    const index = this.indexAtSlot(s, true);
    const bar = index >= 0 ? this.view.bars[index]! : null;
    return { x: bar ? this.time.xOf(this.slotOfIndex(index)) : x, y, time: bar ? bar.time : this.timeOfSlot(s), price: pane.scale.priceAt(y), pane: pane.id, bar, index };
  }

  // ---------------------------------------------------------------------------------------------- layout

  layout(): void {
    const plotW = this.plotWidth();
    const plotH = Math.max(0, this.height - TIME_AXIS_H);
    this.time.width = plotW;
    const sub = this.panes.slice(1);
    const subShare = Math.min(0.6, sub.reduce((s, p) => s + p.ratio, 0));
    let y = 0;
    const mainH = Math.round(plotH * (1 - subShare));
    for (const p of this.panes) {
      const h = p.id === 'main' ? mainH : Math.round(plotH * p.ratio);
      p.rect = { x: 0, y, w: plotW, h: p === this.panes[this.panes.length - 1] ? plotH - y : h };
      p.scale.top = p.rect.y + 6;
      p.scale.height = Math.max(1, p.rect.h - 12);
      y += h;
    }
  }

  private computeIndicators(): void {
    const v = this.view;
    if (!v || this.indicatorRev === v.revision) return;
    this.indicatorRev = v.revision;
    this.indicatorLines.clear();
    const closes = v.bars.map((b) => b.close);
    const times = v.bars.map((b) => b.time);
    const toPts = (vals: (number | null)[]) => {
      const out: LinePoint[] = [];
      for (let i = 0; i < vals.length; i++) if (vals[i] !== null && vals[i] !== undefined) out.push({ time: times[i]!, value: vals[i]! });
      return out;
    };
    let ci = 0;
    for (const [id, s] of this.indicators) {
      const color = s.color ?? INDICATOR_COLORS[ci++ % INDICATOR_COLORS.length]!;
      if (s.type === 'sma' || s.type === 'ema') this.indicatorLines.set(id, { style: { color, width: 1.5, label: `${s.type.toUpperCase()} ${s.period}` }, points: toPts((s.type === 'sma' ? sma : ema)(closes, s.period)) });
      else if (s.type === 'bb') {
        const bb = bollinger(closes, s.period, s.k ?? 2);
        this.indicatorLines.set(`${id}:u`, { style: { color, width: 1, style: 'dashed', label: `BB ${s.period}` }, points: toPts(bb.upper) });
        this.indicatorLines.set(`${id}:m`, { style: { color, width: 1 }, points: toPts(bb.mid) });
        this.indicatorLines.set(`${id}:l`, { style: { color, width: 1, style: 'dashed' }, points: toPts(bb.lower) });
      } else if (s.type === 'rsi') this.indicatorLines.set(id, { style: { color: s.color ?? '#d68cff', width: 1.5, pane: `rsi:${id}`, label: `RSI ${s.period ?? 14}` }, points: toPts(rsi(closes, s.period ?? 14)) });
    }
  }

  private allLines(): Array<[string, LineState]> {
    this.computeIndicators();
    return [...this.indicatorLines, ...this.lines];
  }

  // ---------------------------------------------------------------------------------------------- base layer

  /** Grid, gaps, candles, volume, lines, echoes, shapes, markers, axes. Rebuilt when data or the view changes. */
  buildBase(): Prim[] {
    const p = new Painter();
    const T = this.theme;
    p.rect(0, 0, this.width, this.height, T.background);
    const v = this.view;
    this.layout();
    if (!v || !v.length || this.width < 20 || this.height < 40) {
      p.text(this.width / 2, this.height / 2, v ? 'No data yet' : 'Loading…', `13px ${T.font}`, T.muted, { align: 'center', base: 'middle' });
      return p.prims;
    }
    const range = this.visibleIndices();
    const lines = this.allLines();
    this.fitScales(range, lines);
    const main = this.panes[0]!;
    const plotW = this.plotWidth();

    // Grid: horizontal per pane, vertical from the time ticks.
    const tr = this.visibleRange()!;
    const tticks = timeTicks(tr.from, tr.to, plotW, this.tz);
    for (const pane of this.panes) {
      for (const tv of pane.spec?.guides ?? pane.scale.ticks()) {
        const y = pane.scale.yOf(tv);
        if (y > pane.rect.y && y < pane.rect.y + pane.rect.h) p.line(0, y, plotW, y, T.grid, 1, pane.spec?.guides ? [4, 4] : undefined, true);
      }
    }
    const plotH = this.height - TIME_AXIS_H;
    for (const t of tticks) {
      const x = this.xOfTime(t.time);
      if (x > 0 && x < plotW) p.line(x, 0, x, plotH, T.grid, 1, undefined, true);
    }

    p.clip(main.rect.x, main.rect.y, main.rect.w, main.rect.h);
    this.drawWatermark(p, main.rect);
    if (range) this.drawGaps(p, range, main.rect);
    const echo = this.echoes();
    if (echo) this.drawEchoMatches(p, echo, main.rect);
    if (range && this.opts.volume) this.drawVolume(p, range, main.rect);
    for (const l of this.layers) if (l.z === 'below') l.draw(p, this.view_());
    if (range) this.drawCandles(p, range);
    for (const [, l] of lines) if ((l.style.pane ?? 'main') === 'main') this.drawLine(p, l, main);
    if (echo) this.drawEchoProjection(p, echo);
    this.drawShapes(p, main);
    this.drawMarkers(p);
    this.drawLastPriceLine(p, main);
    for (const l of this.layers) if (l.z === 'above') l.draw(p, this.view_());
    p.unclip();

    for (const pane of this.panes.slice(1)) {
      p.line(0, pane.rect.y, this.width, pane.rect.y, T.border, 1, undefined, true);
      p.clip(pane.rect.x, pane.rect.y, pane.rect.w, pane.rect.h);
      for (const [, l] of lines) if (l.style.pane === pane.id) this.drawLine(p, l, pane);
      if (pane.spec?.label) p.text(8, pane.rect.y + 6, pane.spec.label, `11px ${T.font}`, T.muted, { base: 'top' });
      p.unclip();
    }

    this.drawPriceAxes(p, lines);
    this.drawTimeAxis(p, tticks);
    for (const l of this.layers) if (l.z === 'axes') l.draw(p, this.view_());
    return p.prims;
  }

  private fitScales(range: [number, number] | null, lines: Array<[string, LineState]>): void {
    const v = this.view!;
    const vr = this.visibleRange();
    for (const pane of this.panes) {
      let lo = Infinity;
      let hi = -Infinity;
      if (pane.id === 'main' && range) {
        for (let i = range[0]; i <= range[1]; i++) {
          const b = v.bars[i]!;
          if (b.low < lo) lo = b.low;
          if (b.high > hi) hi = b.high;
        }
        const echo = this.echoes();
        if (echo?.matches.length) {
          const last = v.bars[v.length - 1]!.close;
          for (let k = 0; k < echo.horizon; k++) {
            lo = Math.min(lo, last * (1 + echo.low[k]!));
            hi = Math.max(hi, last * (1 + echo.high[k]!));
          }
        }
      }
      if (vr) {
        for (const [, l] of lines) {
          if ((l.style.pane ?? 'main') !== pane.id) continue;
          const pts = l.points;
          for (let i = lowerBoundPts(pts, vr.from); i < pts.length && pts[i]!.time <= vr.to; i++) {
            const val = pts[i]!.value;
            if (val < lo) lo = val;
            if (val > hi) hi = val;
          }
        }
      }
      if (lo <= hi) pane.scale.fit(lo, hi);
      else if (pane.scale.fixed) pane.scale.fit(0, 1);
    }
  }

  private drawWatermark(p: Painter, r: Rect): void {
    const text = this.opts.watermark === undefined ? `${this.symbol}${this.symbol ? ' · ' : ''}${formatInterval(this.intervalMs)}` : this.opts.watermark;
    if (!text || r.h < 120) return;
    const size = Math.max(18, Math.min(56, r.w / 14));
    p.text(r.x + r.w / 2, r.y + r.h / 2, text, `600 ${size}px ${this.theme.font}`, this.theme.text === DARK.text ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.04)', { align: 'center', base: 'middle' });
  }

  /** Missing data is drawn, not hidden: a hatched band with how much is missing ("show"), or a marked seam ("collapse"). */
  private drawGaps(p: Painter, [i0, i1]: [number, number], r: Rect): void {
    const v = this.view!;
    const T = this.theme;
    for (let i = Math.max(1, i0); i <= i1; i++) {
      const a = v.bars[i - 1]!;
      const b = v.bars[i]!;
      const missing = v.missingBetween(a.time, b.time);
      const brk = v.isSessionBreak(a.time, b.time);
      if (!missing && !brk) continue;
      const xa = this.time.xOf(this.slotOfIndex(i - 1));
      const xb = this.time.xOf(this.slotOfIndex(i));
      if (this.gapMode === 'show' && missing) {
        const x0 = xa + this.time.spacing / 2;
        const w = xb - xa - this.time.spacing;
        if (w <= 0) continue;
        p.push({ k: 'hatch', x: x0, y: r.y, w, h: r.h, color: T.gap, bg: 'rgba(242,180,79,0.04)' });
        if (w > 46) p.text(x0 + w / 2, r.y + 18, `${formatDuration(b.time - a.time - v.intervalMs)} missing`, `11px ${T.font}`, T.warn, { align: 'center', base: 'top', bg: T.surface, pad: 3, r: 3 });
      } else {
        const x = (xa + xb) / 2;
        p.line(x, r.y, x, r.y + r.h, missing ? T.gap : T.border, 1, missing ? [3, 3] : [2, 4], true);
        if (missing && this.time.spacing > 3) p.text(x, r.y + 18, `−${missing}`, `10px ${T.font}`, T.warn, { align: 'center', base: 'top', bg: T.surface, pad: 2, r: 2 });
      }
    }
  }

  private ensureBuf(n: number) {
    if (this.buf.x.length >= n) return;
    const size = Math.max(n, this.buf.x.length * 2, 256);
    this.buf = { n: 0, x: new Float64Array(size), o: new Float64Array(size), h: new Float64Array(size), l: new Float64Array(size), c: new Float64Array(size), vy: new Float64Array(size), vc: new Uint8Array(size) };
  }

  private drawCandles(p: Painter, [i0, i1]: [number, number]): void {
    const v = this.view!;
    const s = this.panes[0]!.scale;
    const n = i1 - i0 + 1;
    this.ensureBuf(n);
    const B = this.buf;
    for (let k = 0; k < n; k++) {
      const b = v.bars[i0 + k]!;
      B.x[k] = this.time.xOf(this.slotOfIndex(i0 + k));
      B.o[k] = s.yOf(b.open);
      B.h[k] = s.yOf(b.high);
      B.l[k] = s.yOf(b.low);
      B.c[k] = s.yOf(b.close);
    }
    // Copies, so a renderer that keeps the list (snapshots, workers) never sees the buffer reused.
    p.push({ k: 'candles', n, x: B.x.slice(0, n), o: B.o.slice(0, n), h: B.h.slice(0, n), l: B.l.slice(0, n), c: B.c.slice(0, n), w: Math.max(1, this.time.spacing * 0.72), up: this.theme.up, down: this.theme.down, flat: this.theme.flat });
  }

  private drawVolume(p: Painter, [i0, i1]: [number, number], r: Rect): void {
    const v = this.view!;
    let max = 0;
    let has = false;
    for (let i = i0; i <= i1; i++) {
      const vol = v.bars[i]!.volume;
      if (vol !== undefined) {
        has = true;
        if (vol > max) max = vol;
      }
    }
    if (!has || max <= 0) return;
    const n = i1 - i0 + 1;
    this.ensureBuf(n);
    const B = this.buf;
    const base = r.y + r.h;
    const hMax = r.h * 0.18;
    for (let k = 0; k < n; k++) {
      const b = v.bars[i0 + k]!;
      B.x[k] = this.time.xOf(this.slotOfIndex(i0 + k));
      B.vy[k] = base - ((b.volume ?? 0) / max) * hMax;
      B.vc[k] = b.close >= b.open ? 0 : 1;
    }
    p.push({ k: 'hist', n, x: B.x.slice(0, n), y: B.vy.slice(0, n), base, w: Math.max(1, this.time.spacing * 0.72), colors: [this.theme.volumeUp, this.theme.volumeDown], colorIdx: B.vc.slice(0, n) });
  }

  private drawLine(p: Painter, l: LineState, pane: PaneState): void {
    const vr = this.visibleRange();
    if (!vr || !l.points.length) return;
    const pts = l.points;
    const slack = this.intervalMs * 2;
    const i0 = Math.max(0, lowerBoundPts(pts, vr.from - slack) - 1);
    const color = l.style.color ?? this.theme.accent;
    if (l.style.kind === 'histogram') {
      const zero = pane.scale.yOf(0);
      for (let i = i0; i < pts.length && pts[i]!.time <= vr.to + slack; i++) {
        const x = this.xOfTime(pts[i]!.time);
        const y = pane.scale.yOf(pts[i]!.value);
        const w = Math.max(1, this.time.spacing * 0.6);
        p.rect(x - w / 2, Math.min(y, zero), w, Math.abs(zero - y) || 1, color);
      }
      return;
    }
    const xy: number[] = [];
    for (let i = i0; i < pts.length && pts[i]!.time <= vr.to + slack; i++) xy.push(this.xOfTime(pts[i]!.time), pane.scale.yOf(pts[i]!.value));
    const dash = DASH[l.style.style ?? 'solid'];
    p.poly(xy, { stroke: color, lw: l.style.width ?? 1.5, ...(dash ? { dash } : {}) });
  }

  private drawEchoMatches(p: Painter, e: EchoResult, r: Rect): void {
    const v = this.view!;
    for (const m of e.matches) {
      const x0 = this.time.xOf(this.slotOfIndex(m.start)) - this.time.spacing / 2;
      const x1 = this.time.xOf(this.slotOfIndex(m.end + e.horizon)) + this.time.spacing / 2;
      if (x1 < 0 || x0 > r.w) continue;
      const xm = this.time.xOf(this.slotOfIndex(m.end)) + this.time.spacing / 2;
      p.rect(x0, r.y, xm - x0, r.h, withAlpha(this.theme.echo, 0.07));
      p.rect(xm, r.y, x1 - xm, r.h, withAlpha(this.theme.echo, 0.03));
      p.text(x0 + 4, r.y + r.h - 6, `echo ${Math.round(m.score * 100)}%`, `10px ${this.theme.font}`, withAlpha(this.theme.echo, 0.8), { base: 'bottom' });
      void v;
    }
  }

  private drawEchoProjection(p: Painter, e: EchoResult): void {
    if (!e.matches.length) return;
    const v = this.view!;
    const s = this.panes[0]!.scale;
    const lastI = v.length - 1;
    const last = v.bars[lastI]!.close;
    const x0 = this.time.xOf(this.slotOfIndex(lastI));
    const step = this.time.spacing;
    const C = this.theme.echo;
    // Each past path, faint.
    for (const m of e.matches) {
      const xy = [x0, s.yOf(last)];
      for (let k = 0; k < e.horizon; k++) xy.push(x0 + (k + 1) * step, s.yOf(last * (1 + m.path[k]!)));
      p.poly(xy, { stroke: withAlpha(C, 0.28), lw: 1 });
    }
    // The middle half of outcomes as a band, the median as a line.
    const band: number[] = [x0, s.yOf(last)];
    for (let k = 0; k < e.horizon; k++) band.push(x0 + (k + 1) * step, s.yOf(last * (1 + e.high[k]!)));
    for (let k = e.horizon - 1; k >= 0; k--) band.push(x0 + (k + 1) * step, s.yOf(last * (1 + e.low[k]!)));
    p.poly(band, { fill: withAlpha(C, 0.14), close: true });
    const med = [x0, s.yOf(last)];
    for (let k = 0; k < e.horizon; k++) med.push(x0 + (k + 1) * step, s.yOf(last * (1 + e.median[k]!)));
    p.poly(med, { stroke: C, lw: 2, dash: [5, 4] });
    const endMove = e.median[e.horizon - 1]! * 100;
    const xe = x0 + e.horizon * step;
    p.text(Math.min(xe, this.plotWidth() - 4), s.yOf(last * (1 + e.median[e.horizon - 1]!)) - 10, `${e.matches.length} echoes · median ${formatPct(endMove)} · history, not a forecast`, `11px ${this.theme.font}`, C, { align: 'right', base: 'bottom', bg: withAlpha(this.theme.surface, 0.85), pad: 3, r: 3 });
  }

  private drawShapes(p: Painter, pane: PaneState): void {
    const T = this.theme;
    const s = pane.scale;
    const font = `11px ${T.font}`;
    const label = (x: number, y: number, text: string | undefined, color: string, align: 'left' | 'center' | 'right' = 'left') => {
      if (text) p.text(x, y, text, font, color, { align, base: 'bottom', bg: withAlpha(T.surface, 0.8), pad: 3, r: 3 });
    };
    for (const sh of this.shapes) {
      const color = sh.color ?? T.accent;
      switch (sh.kind) {
        case 'hline': {
          const y = s.yOf(sh.price);
          p.line(0, y, pane.rect.w, y, color, sh.width ?? 1, sh.dash ? [6, 4] : undefined, true);
          label(8, y - 3, sh.label, color);
          break;
        }
        case 'vline': {
          const x = this.xOfTime(sh.time);
          p.line(x, pane.rect.y, x, pane.rect.y + pane.rect.h, color, 1, [4, 4], true);
          label(x + 4, pane.rect.y + 16, sh.label, color);
          break;
        }
        case 'zone': {
          const y0 = s.yOf(Math.max(sh.from, sh.to));
          const y1 = s.yOf(Math.min(sh.from, sh.to));
          p.rect(0, y0, pane.rect.w, y1 - y0, withAlpha(color, 0.12), withAlpha(color, 0.5), 1);
          label(8, y0 - 3, sh.label, color);
          break;
        }
        case 'trend': {
          let x1 = this.xOfTime(sh.a.time);
          let y1 = s.yOf(sh.a.price);
          let x2 = this.xOfTime(sh.b.time);
          let y2 = s.yOf(sh.b.price);
          if (sh.extend && x2 !== x1) {
            const k = (y2 - y1) / (x2 - x1);
            const xe = pane.rect.w;
            y2 = y2 + k * (xe - x2);
            x2 = xe;
          }
          p.line(x1, y1, x2, y2, color, sh.width ?? 1.5);
          label(Math.min(x1, x2) + 4, Math.min(y1, y2) - 4, sh.label, color);
          void (x1 = x1), (y1 = y1);
          break;
        }
        case 'box':
        case 'ellipse': {
          const xa = this.xOfTime(sh.a.time);
          const xb = this.xOfTime(sh.b.time);
          const ya = s.yOf(sh.a.price);
          const yb = s.yOf(sh.b.price);
          const x = Math.min(xa, xb) - this.time.spacing / 2;
          const w = Math.abs(xb - xa) + this.time.spacing;
          const y = Math.min(ya, yb);
          const h = Math.abs(yb - ya);
          if (sh.kind === 'box') p.rect(x, y, w, h, withAlpha(color, 0.1), color, 1.5, 2);
          else p.ellipse(x + w / 2, y + h / 2, w / 2 + 6, h / 2 + 6, { stroke: color, lw: 2 });
          label(x, y - 6, sh.label, color);
          break;
        }
        case 'arrow': {
          const x = this.xOfTime(sh.at.time);
          const y = s.yOf(sh.at.price);
          const d = sh.dir === 'up' ? 1 : -1;
          const tip = y + d * 6;
          const tail = tip + d * 26;
          p.line(x, tail, x, tip, color, 2);
          p.poly([x, tip, x - 6, tip + d * 9, x + 6, tip + d * 9], { fill: color, close: true });
          if (sh.label) p.text(x, tail + d * 4, sh.label, font, color, { align: 'center', base: d > 0 ? 'top' : 'bottom', bg: withAlpha(T.surface, 0.8), pad: 3, r: 3 });
          break;
        }
        case 'text':
          p.text(this.xOfTime(sh.at.time), s.yOf(sh.at.price), sh.text, `12px ${T.font}`, color, { align: 'center', base: 'middle', bg: withAlpha(T.surface, 0.8), pad: 4, r: 3 });
          break;
        case 'path': {
          const xy: number[] = [];
          for (const pt of sh.points) xy.push(this.xOfTime(pt.time), s.yOf(pt.price));
          p.poly(xy, { stroke: color, lw: 2, ...(sh.dash ? { dash: [6, 4] } : {}) });
          const lastPt = sh.points[sh.points.length - 1];
          if (lastPt) label(this.xOfTime(lastPt.time) + 4, s.yOf(lastPt.price) - 4, sh.label, color);
          break;
        }
      }
    }
  }

  private drawMarkers(p: Painter): void {
    const v = this.view!;
    const s = this.panes[0]!.scale;
    for (const m of this.markers) {
      const i = v.indexOf(m.time) >= 0 ? v.indexOf(m.time) : this.indexAtSlot(this.slotOfTime(m.time), true);
      if (i < 0) continue;
      const b = v.bars[i]!;
      const x = this.time.xOf(this.slotOfIndex(i));
      const color = m.color ?? this.theme.accent;
      const above = m.position === 'above';
      const y = above ? s.yOf(b.high) - 8 : s.yOf(b.low) + 8;
      const d = above ? -1 : 1;
      p.poly([x, y, x - 5, y + d * 8, x + 5, y + d * 8], { fill: color, close: true });
      if (m.text) p.text(x, y + d * 11, m.text, `10px ${this.theme.font}`, color, { align: 'center', base: above ? 'bottom' : 'top' });
    }
  }

  private lastColor(): string {
    const v = this.view!;
    const b = v.bars[v.length - 1]!;
    return this.isLive() ? (b.close >= b.open ? this.theme.up : this.theme.down) : this.theme.flat;
  }

  private drawLastPriceLine(p: Painter, pane: PaneState): void {
    const v = this.view!;
    const b = v.bars[v.length - 1]!;
    const y = pane.scale.yOf(b.close);
    p.line(0, y, pane.rect.w, y, withAlpha(this.lastColor(), 0.7), 1, [2, 3], true);
  }

  private drawPriceAxes(p: Painter, lines: Array<[string, LineState]>): void {
    const T = this.theme;
    const font = `11px ${T.font}`;
    const x0 = this.plotWidth();
    // Axis width only grows within a data set, so live prices never shift the layout by a pixel.
    let need = MIN_AXIS_W;
    for (const pane of this.panes) for (const tv of pane.scale.ticks()) need = Math.max(need, this.measure(this.fmt(tv, pane), font) + 16);
    const last = this.view!.bars[this.view!.length - 1]!;
    need = Math.max(need, this.measure(formatPrice(last.close, this.decimals), `600 ${font}`) + 20);
    if (need > this.axisW) {
      this.axisW = Math.ceil(need);
      this.layout();
    }
    p.rect(x0, 0, this.axisW, this.height, T.background);
    p.line(x0, 0, x0, this.height - TIME_AXIS_H, T.border, 1, undefined, true);
    // The last-price tag (drawn on the overlay, 20 px, or 34 px with the countdown) hides tick labels it would overlap.
    const lastBar = this.view && this.view.length > 0 ? this.view.bars[this.view.length - 1] : undefined;
    const tagY = lastBar ? this.panes[0]!.scale.yOf(lastBar.close) : null;
    for (const pane of this.panes) {
      for (const tv of pane.spec?.guides ?? pane.scale.ticks()) {
        const y = pane.scale.yOf(tv);
        if (y < pane.rect.y + 6 || y > pane.rect.y + pane.rect.h - 6) continue;
        if (pane === this.panes[0] && tagY !== null && y > tagY - 18 && y < tagY + 32) continue;
        p.text(x0 + 8, y, this.fmt(tv, pane), font, T.muted, { base: 'middle' });
      }
      // Latest value labels for lines that ask for one.
      for (const [, l] of lines) {
        if ((l.style.pane ?? 'main') !== pane.id || !l.style.priceLabel) continue;
        const lp = l.points[l.points.length - 1];
        if (!lp) continue;
        const y = pane.scale.yOf(lp.value);
        if (y < pane.rect.y || y > pane.rect.y + pane.rect.h) continue;
        p.text(x0 + 4, y, this.fmt(lp.value, pane), font, '#0d0f12', { base: 'middle', bg: l.style.color ?? T.accent, pad: 3, r: 2 });
      }
    }
    // Labels for horizontal shapes.
    const main = this.panes[0]!;
    for (const sh of this.shapes) {
      if (sh.kind !== 'hline') continue;
      const y = main.scale.yOf(sh.price);
      if (y < main.rect.y || y > main.rect.y + main.rect.h) continue;
      p.text(x0 + 4, y, formatPrice(sh.price, this.decimals), font, '#0d0f12', { base: 'middle', bg: sh.color ?? T.accent, pad: 3, r: 2 });
    }
  }

  private fmt(v: number, pane: PaneState): string {
    return pane.id === 'main' ? formatPrice(v, this.decimals) : formatPrice(v, pane.scale.max - pane.scale.min >= 20 ? 0 : 2);
  }

  private drawTimeAxis(p: Painter, ticks: ReturnType<typeof timeTicks>): void {
    const T = this.theme;
    const y = this.height - TIME_AXIS_H;
    const plotW = this.plotWidth();
    p.rect(0, y, this.width, TIME_AXIS_H, T.background);
    p.line(0, y, this.width, y, T.border, 1, undefined, true);
    let lastX = -Infinity;
    this.timeLabelSpans = [];
    for (const t of ticks) {
      const x = this.xOfTime(t.time);
      if (x < 20 || x > plotW - 20 || x - lastX < 56) continue;
      lastX = x;
      const font = `${t.major ? '600 ' : ''}11px ${T.font}`;
      const half = this.measure(t.label, font) / 2 + 3;
      this.timeLabelSpans.push([x - half, x + half]);
      p.text(x, y + TIME_AXIS_H / 2, t.label, font, t.major ? T.text : T.muted, { align: 'center', base: 'middle' });
    }
  }

  /** Where the time axis labels sit (x ranges), so the crosshair label can hide the ones it touches, whole. */
  private timeLabelSpans: Array<[number, number]> = [];

  // ---------------------------------------------------------------------------------------------- overlay layer

  isLive(now = Date.now()): boolean {
    const at = this.base?.quality.lastUpdateAt;
    if ((this.status ?? (at != null ? 'live' : null)) !== 'live') return false;
    return at === null || at === undefined || now - at < this.opts.staleAfterMs;
  }

  /** Crosshair, legend, last-price label with countdown, status, selection. Rebuilt on pointer moves and each second. */
  buildOverlay(now = Date.now()): Prim[] {
    const p = new Painter();
    const v = this.view;
    if (!v || !v.length || this.width < 20 || this.height < 40) return p.prims;
    const T = this.theme;
    const font = `11px ${T.font}`;
    const plotW = this.plotWidth();
    const plotH = this.height - TIME_AXIS_H;
    const main = this.panes[0]!;

    // Selection (range inspector).
    if (this.selection) {
      const xa = this.xOfTime(Math.min(this.selection.a, this.selection.b));
      const xb = this.xOfTime(Math.max(this.selection.a, this.selection.b));
      const x = Math.max(0, xa - this.time.spacing / 2);
      const w = Math.min(plotW, xb + this.time.spacing / 2) - x;
      if (w > 0) {
        p.rect(x, 0, w, plotH, T.selection);
        p.line(x, 0, x, plotH, withAlpha(T.accent, 0.6), 1, undefined, true);
        p.line(x + w, 0, x + w, plotH, withAlpha(T.accent, 0.6), 1, undefined, true);
      }
      const st = this.selectionStats();
      if (st) this.drawStatsCard(p, st, x, w);
    }

    // Last price label on the axis, with a countdown to the candle's close while live.
    const last = v.bars[v.length - 1]!;
    const ly = main.scale.yOf(last.close);
    if (ly >= main.rect.y && ly <= main.rect.y + main.rect.h) {
      const color = this.lastColor();
      const left = last.time + v.intervalMs - now;
      const live = this.isLive(now);
      const showCountdown = live && left > 0 && left <= v.intervalMs && v.intervalMs <= 86_400_000;
      p.rect(plotW + 1, ly - 10, this.axisW - 2, showCountdown ? 34 : 20, color, undefined, undefined, 2);
      p.text(plotW + 7, ly, formatPrice(last.close, this.decimals), `600 ${font}`, '#0d0f12', { base: 'middle' });
      if (showCountdown) p.text(plotW + 7, ly + 15, formatDuration(left), `10px ${T.font}`, 'rgba(13,15,18,0.75)', { base: 'middle' });
    }

    for (const l of this.layers) if (l.z === 'overlay') l.draw(p, this.view_());

    // Crosshair.
    const ch = this.crosshair();
    if (ch && this.hover && this.hover.x <= plotW && this.hover.y <= plotH) {
      p.line(ch.x, 0, ch.x, plotH, T.crosshair, 1, [4, 4], true);
      p.line(0, ch.y, plotW, ch.y, T.crosshair, 1, [4, 4], true);
      const pane = this.pane(ch.pane);
      const label = this.fmt(ch.price, pane);
      p.rect(plotW + 1, ch.y - 10, this.axisW - 2, 20, T.labelBg, undefined, undefined, 2);
      p.text(plotW + 7, ch.y, label, font, T.labelText, { base: 'middle' });
      const tl = formatCrosshair(ch.time, v.intervalMs, this.tz);
      const tw = this.measure(tl, font) + 14;
      const tx = Math.max(0, Math.min(plotW - tw, ch.x - tw / 2));
      // Hide, whole, every axis label the crosshair label touches, so none peeks out half-covered.
      let mx0 = tx, mx1 = tx + tw;
      for (const [a, b] of this.timeLabelSpans) if (b > tx - 4 && a < tx + tw + 4) { mx0 = Math.min(mx0, a); mx1 = Math.max(mx1, b); }
      mx0 = Math.max(0, mx0 - 2); mx1 = Math.min(plotW, mx1 + 2);
      p.rect(mx0, plotH + 1, mx1 - mx0, TIME_AXIS_H - 2, T.background === 'transparent' ? (T.axisBg ?? T.surface) : T.background);
      p.rect(tx, plotH + 2, tw, TIME_AXIS_H - 4, T.labelBg, undefined, undefined, 2);
      p.text(tx + tw / 2, plotH + TIME_AXIS_H / 2, tl, font, T.labelText, { align: 'center', base: 'middle' });
    }

    if (this.opts.legend) this.drawLegend(p, ch?.bar ?? last, ch?.index ?? v.length - 1);
    if (this.opts.status) this.drawStatus(p, now);
    return p.prims;
  }

  private drawLegend(p: Painter, b: Bar, index: number): void {
    const T = this.theme;
    const font = `12px ${T.font}`;
    let x = 10;
    const y = 16;
    const seg = (text: string, color: string, f = font) => {
      p.text(x, y, text, f, color, { base: 'middle' });
      x += this.measure(text, f) + 6;
    };
    if (this.symbol) seg(this.symbol, T.text, `600 13px ${T.font}`);
    seg(formatInterval(this.intervalMs), T.muted);
    const up = b.close >= b.open;
    const col = up ? T.up : T.down;
    for (const [k, val] of [
      ['O', b.open],
      ['H', b.high],
      ['L', b.low],
      ['C', b.close],
    ] as const) {
      seg(k, T.muted);
      x -= 3;
      seg(formatPrice(val, this.decimals), col);
    }
    const prev = this.view!.bars[index - 1];
    if (prev) seg(formatPct(((b.close - prev.close) / prev.close) * 100), col);
    if (b.volume !== undefined) {
      seg('Vol', T.muted);
      x -= 3;
      seg(formatCompact(b.volume), T.text);
    }
    // Indicator values at the same candle.
    let ly = 34;
    for (const [, l] of this.allLines()) {
      if ((l.style.pane ?? 'main') !== 'main' || !l.style.label) continue;
      const i = lowerBoundPts(l.points, b.time);
      const pt = l.points[i];
      if (!pt || pt.time !== b.time) continue;
      p.text(10, ly, `${l.style.label}  ${formatPrice(pt.value, this.decimals)}`, `11px ${T.font}`, l.style.color ?? T.accent, { base: 'middle' });
      ly += 16;
    }
  }

  private drawStatus(p: Painter, now: number): void {
    const T = this.theme;
    const q = this.base!.quality;
    const age = q.lastUpdateAt === null ? null : now - q.lastUpdateAt;
    // A host that never reports a feed status still gets an honest one: live while updates arrive, stale when they stop.
    const status = this.status ?? (q.lastUpdateAt !== null ? 'live' : null);
    const stale = status === 'live' && age !== null && age >= this.opts.staleAfterMs;
    const [text, color] =
      status === null
        ? ['', T.muted]
        : status === 'live'
        ? stale
          ? [`● STALE · no update for ${formatDuration(age!)}`, T.warn]
          : ['● LIVE', T.up]
        : status === 'reconnecting'
          ? [`↻ RECONNECTING${this.statusDetail ? ` · ${this.statusDetail}` : ''}`, T.warn]
          : status === 'connecting'
            ? ['… CONNECTING', T.muted]
            : status === 'paused'
              ? ['❚❚ PAUSED', T.muted]
              : status === 'stale'
                ? [`● STALE${this.statusDetail ? ` · ${this.statusDetail}` : ''}`, T.warn]
                : ['○ OFFLINE', T.muted];
    const font = `600 11px ${T.font}`;
    const right = this.plotWidth() - 10;
    if (text) p.text(right, 16, text, font, color, { align: 'right', base: 'middle', bg: withAlpha(T.surface, 0.85), pad: 4, r: 3 });
    // Data honesty line: only what actually happened.
    const notes: string[] = [];
    if (q.gaps) notes.push(`${q.gaps} gap${q.gaps > 1 ? 's' : ''} (${q.missingIntervals} missing)`);
    if (q.duplicates) notes.push(`${q.duplicates} duplicate${q.duplicates > 1 ? 's' : ''} ignored`);
    if (q.outOfOrder) notes.push(`${q.outOfOrder} late`);
    if (q.corrections) notes.push(`${q.corrections} corrected`);
    if (q.rejected) notes.push(`${q.rejected} rejected`);
    if (notes.length) p.text(right, 34, notes.join(' · '), `11px ${T.font}`, T.muted, { align: 'right', base: 'middle', bg: withAlpha(T.surface, 0.85), pad: 3, r: 3 });
  }

  private drawStatsCard(p: Painter, st: RangeStats, selX: number, selW: number): void {
    const T = this.theme;
    const d = this.decimals;
    const rows: Array<[string, string, string?]> = [
      ['Change', `${formatPrice(st.change, d)}  ${formatPct(st.changePct)}`, st.change >= 0 ? T.up : T.down],
      ['High / Low', `${formatPrice(st.high, d)} / ${formatPrice(st.low, d)}`],
      ['Max drawdown', formatPct(st.maxDrawdownPct), T.down],
      ['Max run-up', formatPct(st.maxRunupPct), T.up],
      ['Candles', `${st.bars}  (${st.upBars} up · ${st.downBars} down)`],
      ['Duration', formatDuration(st.to - st.from + this.intervalMs)],
      ['Volatility', `${st.volatilityPct.toFixed(3)}% per candle`],
    ];
    if (st.volume !== null) rows.push(['Volume', formatCompact(st.volume)]);
    if (st.missingIntervals) rows.push(['Missing data', `${st.missingIntervals} interval${st.missingIntervals > 1 ? 's' : ''}`, T.warn]);
    const font = `12px ${T.font}`;
    const w = 236;
    const h = 30 + rows.length * 18;
    let x = selX + selW + 10;
    if (x + w > this.plotWidth() - 6) x = Math.max(6, selX - w - 10);
    const y = 46;
    p.rect(x, y, w, h, withAlpha(T.surface, 0.94), T.border, 1, 6);
    p.text(x + 12, y + 16, 'Range', `600 12px ${T.font}`, T.text, { base: 'middle' });
    p.text(x + w - 12, y + 16, 'Esc to clear', `10px ${T.font}`, T.muted, { align: 'right', base: 'middle' });
    rows.forEach(([k, val, c], i) => {
      const ry = y + 36 + i * 18;
      p.text(x + 12, ry, k, font, T.muted, { base: 'middle' });
      p.text(x + w - 12, ry, val, font, c ?? T.text, { align: 'right', base: 'middle' });
    });
  }
}

// ------------------------------------------------------------------------------------------------ helpers

function lowerBoundPts(pts: readonly LinePoint[], t: number): number {
  let lo = 0;
  let hi = pts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid]!.time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function resolveTheme(t: ChartOptions['theme']): Theme {
  if (t === 'light') return { ...LIGHT };
  if (t === 'dark' || t === undefined) return { ...DARK };
  const merged = { ...DARK, ...t };
  if (!t.surface && t.background && t.background !== 'transparent' && !t.background.startsWith('rgba')) merged.surface = t.background;
  return merged;
}

/** "#8fb7ff" or "rgb(…)" with a new alpha. Leaves rgba()/named colours as they are. */
export function withAlpha(color: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (m) {
    const n = parseInt(m[1]!, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  return color;
}
