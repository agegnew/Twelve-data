// createChart: the public API. It wires the three layers together and owns the browser resources:
//
//   core/   ChartModel: data, scales, layout and the display list (pure TypeScript, no DOM)
//   render/ CanvasRenderer: paints the display list on two canvases
//   input/  attachInput: pointer, wheel and keyboard events → model commands
//
// Redraws are coalesced: any number of updates between two frames cost one paint (a dirty flag plus one
// requestAnimationFrame). Pointer moves repaint only the overlay canvas. A ResizeObserver repaints synchronously
// so resizing never shows a blank frame. destroy() releases every listener, frame, timer, observer and canvas;
// debug() reports the live counts so this can be checked rather than claimed.
import type { EchoOptions, EchoResult, RangeStats } from './core/analytics.ts';
import { type ChartModel as Model, ChartModel, type ChartOptions, type CrosshairInfo, type DataOptions, type IndicatorSpec, type Layer, type LineStyle, type Marker, type PaneSpec, type Shape } from './core/model.ts';
import type { Bar, DataQuality, FeedStatus, LinePoint, Tick, UpdateResult } from './core/types.ts';
import { attachInput, type InteractionOptions } from './input/dom.ts';
import { CanvasRenderer } from './render/canvas.ts';

export interface CreateChartOptions extends ChartOptions {
  interaction?: Partial<InteractionOptions>;
}

export interface ChartEvents {
  /** The pointer moved over a candle (or left: null). */
  crosshair: CrosshairInfo | null;
  /** Click or tap on the plot. */
  click: CrosshairInfo;
  /** The visible time range changed (pan, zoom, resize, new data while following). */
  viewChange: { from: number; to: number; follow: boolean; barsLeftOfView: number };
  /** The measured range changed (null: cleared). */
  selection: RangeStats | null;
  /** The data layer was just painted (performance.now() time): the moment new data reached the screen. */
  paint: { at: number };
}

export interface DebugCounters {
  listeners: number;
  frames: number;
  timers: number;
  observers: number;
  /** Paints since creation (base layer), and overlay-only paints. */
  basePaints: number;
  overlayPaints: number;
  /** Updates received vs. paints: shows coalescing. */
  updates: number;
  destroyed: boolean;
}

export interface Chart {
  /** Replaces the series. Input can be unsorted or contain duplicates; it's cleaned and the result reported. */
  setData(bars: readonly Bar[], opts: DataOptions): { accepted: number; duplicates: number; rejected: number };
  /** Older history (paging back). The view does not move. Returns how many bars were added. */
  prependHistory(bars: readonly Bar[]): number;
  /** A full candle from a live feed: appended, updated, inserted in order, or ignored as a duplicate. */
  update(bar: Bar): UpdateResult;
  /** A single trade/price event, aggregated into its candle. */
  pushTick(tick: Tick): UpdateResult;
  /** Many candles at once (reconnect backfill): one repaint. */
  merge(bars: readonly Bar[]): Record<UpdateResult['kind'], number>;
  /** Re-buckets the raw data into a coarser candle size (5m → 1h) without refetching. */
  setTimeframe(interval: string | number): boolean;
  setStatus(status: FeedStatus, detail?: string): void;

  setLine(id: string, points: readonly LinePoint[], style?: LineStyle): void;
  removeLine(id: string): void;
  addIndicator(spec: IndicatorSpec): string;
  removeIndicator(id: string): void;
  addPane(spec: PaneSpec): void;
  removePane(id: string): void;
  setShapes(shapes: readonly Shape[]): void;
  setMarkers(markers: readonly Marker[]): void;
  /** A custom layer drawing with the same primitives as the chart. Returns a remover. */
  addLayer(layer: Layer): () => void;
  /** Overlays the past moments shaped most like now, and what followed them. Null turns it off. */
  showEchoes(opts: EchoOptions | null): EchoResult | null;
  /** Measures a time range (or clears it with null). */
  setSelection(from: number | null, to?: number): RangeStats | null;

  fitContent(): void;
  scrollToLatest(): void;
  scrollToTime(time: number): void;
  setVisibleRange(from: number, to: number): void;
  getVisibleRange(): { from: number; to: number } | null;
  isFollowing(): boolean;

  timeToX(time: number): number;
  xToTime(x: number): number;
  priceToY(price: number, pane?: string): number;
  yToPrice(y: number, pane?: string): number;
  /** Plot area size in CSS pixels (excluding the axes). */
  plotSize(): { width: number; height: number };
  /** Pixels per candle at the current zoom. */
  barSpacing(): number;
  /** Repaints on the next frame (a custom layer's state changed). */
  invalidate(): void;

  on<K extends keyof ChartEvents>(event: K, fn: (e: ChartEvents[K]) => void): () => void;
  setOptions(o: ChartOptions): void;
  setInteraction(o: Partial<InteractionOptions>): void;
  getQuality(): DataQuality;
  /** A copy of the newest candle (the raw series itself is never handed out). */
  lastBar(): Bar | null;
  /** Copies of the candles at or around a time: [at or before, at or after]. */
  barAt(time: number): Bar | null;
  /** Number of candles held (after aggregation). */
  barCount(): number;
  /** Both layers flattened into one canvas, for "save image". */
  toCanvas(): HTMLCanvasElement;
  /** Forces a size (otherwise the container is observed). */
  resize(width?: number, height?: number): void;
  /** Paints now instead of on the next frame (tests, screenshots). */
  flush(): void;
  debug(): DebugCounters;
  destroy(): void;
  readonly destroyed: boolean;
}

export function createChart(container: HTMLElement, options: CreateChartOptions = {}): Chart {
  if (!container || !container.ownerDocument) throw new TypeError('createChart: container must be a DOM element');
  const win = container.ownerDocument.defaultView;
  if (!win) throw new Error('createChart: the container is not in a window');

  const renderer = new CanvasRenderer(container);
  // A host that handles the keyboard itself keeps the focus on its own element (one tab stop, not two).
  if (options.interaction?.keyboard === false) renderer.root.tabIndex = -1;
  const model: Model = new ChartModel(options, renderer.measure);
  const ac = new AbortController();
  const counters = { listeners: 0, frames: 0, timers: 0, observers: 0, basePaints: 0, overlayPaints: 0, updates: 0 };
  const handlers = new Map<keyof ChartEvents, Set<(e: never) => void>>();
  let raf = 0;
  let dirtyBase = true;
  let dirtyOverlay = true;
  let destroyed = false;
  let lastView = '';
  let lastHoverKey = '';

  const emit = <K extends keyof ChartEvents>(k: K, e: ChartEvents[K]) => {
    for (const fn of handlers.get(k) ?? []) {
      try {
        (fn as (e: ChartEvents[K]) => void)(e);
      } catch (err) {
        // A host handler must not break the chart's frame loop.
        win.console?.error?.(err);
      }
    }
  };

  const invalidate = (base = true) => {
    if (destroyed) return;
    if (base) dirtyBase = true;
    dirtyOverlay = true;
    if (!raf) {
      raf = win.requestAnimationFrame(frame);
      counters.frames++;
    }
  };

  function paint() {
    if (destroyed) return;
    if (dirtyBase) {
      const w0 = model.axisW;
      let prims = model.buildBase();
      // The price axis grew to fit a wider label: lay out once more so nothing is drawn under it.
      if (model.axisW !== w0) prims = model.buildBase();
      renderer.render('base', prims);
      counters.basePaints++;
      if (handlers.get('paint')?.size) emit('paint', { at: performance.now() });
      dirtyBase = false;
      dirtyOverlay = true;
    }
    if (dirtyOverlay) {
      renderer.render('overlay', model.buildOverlay());
      counters.overlayPaints++;
      dirtyOverlay = false;
    }
    const vr = model.visibleRange();
    if (vr) {
      const key = `${vr.from}|${vr.to}|${model.time.follow}`;
      if (key !== lastView) {
        lastView = key;
        const idx = model.visibleIndices();
        emit('viewChange', { from: vr.from, to: vr.to, follow: model.time.follow, barsLeftOfView: idx ? idx[0] : 0 });
      }
    }
  }

  function frame() {
    raf = 0;
    counters.frames--;
    paint();
  }

  const dpr = () => Math.max(1, Math.min(4, win.devicePixelRatio || 1));
  let size = { w: 0, h: 0 };
  const applySize = (w: number, h: number) => {
    size = { w, h };
    renderer.resize(w, h, dpr());
    model.resize(w, h);
    dirtyBase = true;
    dirtyOverlay = true;
    paint(); // synchronously: a resized canvas is blank until painted
  };

  // Size: observe the container. The first measurement happens now so the chart paints on creation.
  const rect = container.getBoundingClientRect();
  applySize(rect.width, rect.height);
  let ro: ResizeObserver | null = null;
  if (typeof win.ResizeObserver === 'function') {
    ro = new win.ResizeObserver((entries) => {
      const r = entries[entries.length - 1]?.contentRect;
      if (r && (Math.floor(r.width) !== Math.floor(size.w) || Math.floor(r.height) !== Math.floor(size.h))) applySize(r.width, r.height);
    });
    ro.observe(container);
    counters.observers++;
  }
  // Moving the window to a screen with another pixel density re-renders at the new density.
  const watchDpr = () => {
    if (!win.matchMedia) return;
    const mq = win.matchMedia(`(resolution: ${win.devicePixelRatio || 1}dppx)`);
    mq.addEventListener(
      'change',
      () => {
        counters.listeners--;
        applySize(size.w, size.h);
        if (!destroyed) watchDpr();
      },
      { once: true, signal: ac.signal },
    );
    counters.listeners++;
  };
  watchDpr();

  // Once a second: candle countdown and staleness. Repaints only the overlay.
  const tick = setInterval(() => {
    if (model.view?.length) invalidate(false);
  }, 1000);
  counters.timers++;

  // Range selection snaps to whole candles.
  const timeOfBarAtX = (x: number): number | null => {
    const v = model.view;
    if (!v?.length) return null;
    const i = model.indexAtSlot(model.time.slotAt(Math.max(0, Math.min(model.plotWidth(), x))));
    return i >= 0 ? v.bars[i]!.time : null;
  };
  let selAnchor: number | null = null;
  const info = (x: number, y: number): CrosshairInfo => {
    const prev = model.hover;
    model.hover = { x, y };
    const c = model.crosshair()!;
    model.hover = prev;
    return c ? { ...c, bar: c.bar ? { ...c.bar } : null } : { x, y, time: model.timeAtX(x), price: model.priceAtY(y), pane: 'main', bar: null, index: -1 };
  };

  const input = attachInput(
    renderer.inputElement,
    {
      counters,
      region: (x, y) => model.region(x, y),
      hover(p) {
        model.hover = p;
        invalidate(false);
        const c = p ? model.crosshair() : null;
        const key = c ? `${c.index}|${c.pane}|${Math.round(c.y)}` : '';
        if (key !== lastHoverKey) {
          lastHoverKey = key;
          emit('crosshair', c ? { ...c, bar: c.bar ? { ...c.bar } : null } : null);
        }
      },
      pan(dx, dy, y) {
        model.panBy(dx);
        const pane = model.paneAt(y);
        if (dy && pane && pane.scale.mode === 'manual') pane.scale.shift(dy);
        invalidate();
      },
      zoom(f, x) {
        model.zoomAt(f, Number.isFinite(x) ? x : model.plotWidth());
        invalidate();
      },
      stretchPrice(f, y) {
        (model.paneAt(y) ?? model.pane()).scale.stretch(f);
        invalidate();
      },
      resetPrice(y) {
        (model.paneAt(y) ?? model.pane()).scale.reset();
        invalidate();
      },
      reset() {
        for (const p of model.panes) p.scale.reset();
        model.scrollToLatest();
        invalidate();
      },
      selectStart(x) {
        selAnchor = timeOfBarAtX(x);
        if (selAnchor !== null) model.setSelection(selAnchor, selAnchor);
        invalidate(false);
      },
      selectMove(x) {
        const t = timeOfBarAtX(x);
        if (selAnchor !== null && t !== null) model.setSelection(selAnchor, t);
        invalidate(false);
      },
      selectEnd() {
        emit('selection', model.selectionStats());
      },
      selectClear() {
        model.setSelection(null);
        selAnchor = null;
        invalidate(false);
        emit('selection', null);
      },
      click(x, y) {
        if (model.region(x, y) === 'plot') emit('click', info(x, y));
      },
      key(a) {
        const step = Math.max(40, model.plotWidth() / 8);
        if (a === 'left') model.panBy(step);
        else if (a === 'right') model.panBy(-step);
        else if (a === 'zoomIn') model.zoomAt(1.25, model.plotWidth() / 2);
        else if (a === 'zoomOut') model.zoomAt(0.8, model.plotWidth() / 2);
        else if (a === 'latest') model.scrollToLatest();
        else if (a === 'fit') model.fit();
        else if (a === 'escape') {
          model.setSelection(null);
          model.hover = null;
          emit('selection', null);
        }
        invalidate();
      },
    },
    options.interaction,
  );

  const live = <T>(fn: () => T): T => {
    if (destroyed) throw new Error('chart was destroyed');
    return fn();
  };
  const dataChanged = <T>(r: T): T => {
    counters.updates++;
    invalidate();
    return r;
  };

  const api: Chart = {
    setData: (bars, o) => live(() => dataChanged(model.setData(bars, o))),
    prependHistory: (bars) => live(() => dataChanged(model.prependHistory(bars))),
    update: (bar) =>
      live(() => {
        const r = model.update(bar);
        counters.updates++;
        if (r.kind !== 'duplicate') invalidate(r.kind !== 'rejected');
        return r;
      }),
    pushTick: (t) =>
      live(() => {
        const r = model.pushTick(t);
        counters.updates++;
        if (r.kind !== 'duplicate') invalidate(r.kind !== 'rejected');
        return r;
      }),
    merge: (bars) => live(() => dataChanged(model.merge(bars))),
    setTimeframe: (i) => live(() => dataChanged(model.setTimeframe(i))),
    setStatus(s, detail = '') {
      if (destroyed) return;
      model.status = s;
      model.statusDetail = detail;
      invalidate();
    },

    setLine: (id, pts, style) => live(() => (model.setLine(id, pts, style), invalidate())),
    removeLine: (id) => live(() => (model.removeLine(id), invalidate())),
    addIndicator: (spec) => live(() => dataChanged(model.addIndicator(spec))),
    removeIndicator: (id) => live(() => (model.removeIndicator(id), invalidate())),
    addPane: (spec) => live(() => (model.addPane(spec), invalidate())),
    removePane: (id) => live(() => (model.removePane(id), invalidate())),
    setShapes: (shapes) => live(() => ((model.shapes = shapes.map((s) => ({ ...s }))), invalidate())),
    setMarkers: (m) => live(() => ((model.markers = m.map((x) => ({ ...x }))), invalidate())),
    addLayer(layer) {
      live(() => {
        model.layers = [...model.layers.filter((l) => l.id !== layer.id), layer];
        invalidate();
      });
      return () => {
        if (destroyed) return;
        model.layers = model.layers.filter((l) => l !== layer);
        invalidate();
      };
    },
    showEchoes: (o) => live(() => dataChanged(model.showEchoes(o))),
    setSelection: (from, to) =>
      live(() => {
        model.setSelection(from, to);
        invalidate(false);
        const s = model.selectionStats();
        emit('selection', s);
        return s;
      }),

    fitContent: () => live(() => (model.fit(), invalidate())),
    scrollToLatest: () => live(() => (model.scrollToLatest(), invalidate())),
    scrollToTime: (t) => live(() => (model.scrollToTime(t), invalidate())),
    setVisibleRange: (a, b) => live(() => (model.setVisibleRange(a, b), invalidate())),
    getVisibleRange: () => (destroyed ? null : model.visibleRange()),
    isFollowing: () => model.time.follow,

    timeToX: (t) => model.xOfTime(t),
    xToTime: (x) => model.timeAtX(x),
    priceToY: (p, pane) => model.yOfPrice(p, pane),
    yToPrice: (y, pane) => model.priceAtY(y, pane),
    plotSize: () => ({ width: model.plotWidth(), height: model.pane().rect.h }),
    barSpacing: () => model.time.spacing,
    invalidate: () => invalidate(),

    on(event, fn) {
      let set = handlers.get(event);
      if (!set) handlers.set(event, (set = new Set()));
      set.add(fn as (e: never) => void);
      return () => void set!.delete(fn as (e: never) => void);
    },
    setOptions: (o) => live(() => (model.setOptions(o), invalidate())),
    setInteraction: (o) => input.set(o),
    getQuality: () => model.quality(),
    lastBar: () => {
      const b = model.view?.last();
      return b ? { ...b } : null;
    },
    barAt(t) {
      const v = model.view;
      if (!v) return null;
      const i = v.indexOf(t);
      return i >= 0 ? { ...v.bars[i]! } : null;
    },
    barCount: () => model.view?.length ?? 0,
    toCanvas: () => live(() => (paint(), renderer.toCanvas())),
    resize(w, h) {
      if (destroyed) return;
      const r = container.getBoundingClientRect();
      applySize(w ?? r.width, h ?? r.height);
    },
    flush() {
      if (destroyed) return;
      if (raf) {
        win.cancelAnimationFrame(raf);
        raf = 0;
        counters.frames--;
      }
      paint();
    },
    debug: () => ({ ...counters, destroyed }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (raf) {
        win.cancelAnimationFrame(raf);
        raf = 0;
        counters.frames--;
      }
      clearInterval(tick);
      counters.timers--;
      ro?.disconnect();
      if (ro) counters.observers--;
      input.destroy();
      ac.abort();
      counters.listeners = 0;
      handlers.clear();
      model.layers = [];
      renderer.destroy();
    },
    get destroyed() {
      return destroyed;
    },
  };
  return api;
}
