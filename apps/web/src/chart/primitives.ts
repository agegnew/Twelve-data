// Trace's chart layers: small canvas painters (evidence focus, AI marks, the person's drawings, echoes, the scenario
// handle) run inside our chart's own paint (@trace/chart, through ChartController's bridge), so they move with every
// scroll and zoom without React or extra DOM. Each keeps plain numeric state; nothing here touches market decimals.
// Positions are logical bar indexes into the loaded bars (fractional allowed) and chart prices.
import { C, FONT, withAlpha } from './theme.ts';

/** What a layer may ask the chart: the bridge in ChartController answers from @trace/chart's scales. */
export interface PrimitiveHost {
  logicalToCoordinate(index: number): number | null;
  getVisibleLogicalRange(): { from: number; to: number } | null;
  priceToCoordinate(price: number): number | null;
}
interface MediaScope {
  context: CanvasRenderingContext2D;
  mediaSize: { width: number; height: number };
}
interface BitmapScope {
  context: CanvasRenderingContext2D;
  bitmapSize: { width: number; height: number };
  horizontalPixelRatio: number;
  verticalPixelRatio: number;
}
/** A paint target in CSS pixels (media) or device pixels (bitmap), both with the plot's top-left at 0,0. */
export interface Target {
  useMediaCoordinateSpace(cb: (s: MediaScope) => void): void;
  useBitmapCoordinateSpace(cb: (s: BitmapScope) => void): void;
}
export interface IPrimitivePaneRenderer {
  draw(target: Target): void;
  drawBackground?(target: Target): void;
}
export interface IPrimitivePaneView {
  zOrder(): 'bottom' | 'normal' | 'top';
  renderer(): IPrimitivePaneRenderer | null;
}
export interface ISeriesPrimitiveAxisView {
  coordinate(): number;
  text(): string;
  textColor(): string;
  backColor(): string;
  visible?(): boolean;
}
interface PrimitiveHoveredItem {
  externalId: string;
  cursorStyle?: string;
  zOrder: string;
  distance?: number;
  hitTestPriority?: number;
}
/** A layer the bridge can paint. */
export interface ChartPrimitive {
  attached(host: PrimitiveHost, requestUpdate: () => void): void;
  detached(): void;
  paneViews(): readonly IPrimitivePaneView[];
  priceAxisViews?(): readonly ISeriesPrimitiveAxisView[];
  timeAxisViews?(): readonly ISeriesPrimitiveAxisView[];
}

abstract class BasePrimitive implements ChartPrimitive {
  protected host: PrimitiveHost | null = null;
  private request: (() => void) | null = null;

  attached(host: PrimitiveHost, requestUpdate: () => void) {
    this.host = host;
    this.request = requestUpdate;
  }
  detached() {
    this.host = null;
    this.request = null;
  }
  abstract paneViews(): readonly IPrimitivePaneView[];
  /** Asks the chart for a redraw in the next frame (cheap; merged with any other pending invalidation). */
  requestUpdate() {
    this.request?.();
  }
  /** Bar index (fractional allowed) to pixel. */
  protected x(index: number): number | null {
    return this.host?.logicalToCoordinate(index) ?? null;
  }
  /** Pixel distance between neighbouring bars at the current zoom. */
  protected spacing(index: number): number {
    const a = this.x(index);
    const b = this.x(index + 1);
    return a !== null && b !== null ? Math.max(1, b - a) : 6;
  }
  protected y(price: number): number | null {
    return this.host?.priceToCoordinate(price) ?? null;
  }
}

/**
 * Invisible layer whose renderer runs inside every main-canvas paint (not crosshair-only repaints): the exact moment
 * new data reaches the screen, for the speed HUD.
 */
export class FrameProbe extends BasePrimitive {
  private readonly views: readonly IPrimitivePaneView[];
  constructor(onPaint: () => void) {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: () => onPaint() };
    this.views = [{ zOrder: () => 'normal', renderer: () => renderer }];
  }
  paneViews() {
    return this.views;
  }
}

// ------------------------------------------------------------------ Bollinger band fill
export interface BandData {
  upper: Array<number | null>;
  lower: Array<number | null>;
}

/** Fills between the upper and lower Bollinger lines for the visible bars only. */
export class BandFill extends BasePrimitive {
  private data: BandData = { upper: [], lower: [] };
  private readonly views: readonly IPrimitivePaneView[];
  constructor(private readonly fill: string) {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: () => {}, drawBackground: (t) => this.draw(t) };
    this.views = [{ zOrder: () => 'bottom', renderer: () => renderer }];
  }
  setData(d: BandData) {
    this.data = d;
    this.requestUpdate();
  }
  paneViews() {
    return this.views;
  }
  private draw(target: Target) {
    const range = this.host?.getVisibleLogicalRange();
    if (!range) return;
    const { upper, lower } = this.data;
    const from = Math.max(0, Math.floor(range.from) - 1);
    const to = Math.min(upper.length - 1, Math.ceil(range.to) + 1);
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.fillStyle = this.fill;
      let top: Array<[number, number]> = [];
      let bottom: Array<[number, number]> = [];
      const flush = () => {
        if (top.length > 1) {
          ctx.beginPath();
          ctx.moveTo(top[0]![0], top[0]![1]);
          for (const [px, py] of top) ctx.lineTo(px, py);
          for (let i = bottom.length - 1; i >= 0; i--) ctx.lineTo(bottom[i]![0], bottom[i]![1]);
          ctx.closePath();
          ctx.fill();
        }
        top = [];
        bottom = [];
      };
      for (let i = from; i <= to; i++) {
        const u = upper[i];
        const l = lower[i];
        const x = this.x(i);
        const yu = u === null || u === undefined ? null : this.y(u);
        const yl = l === null || l === undefined ? null : this.y(l);
        if (x === null || yu === null || yl === null) {
          flush();
          continue;
        }
        top.push([x, yu]);
        bottom.push([x, yl]);
      }
      flush();
    });
  }
}

// ------------------------------------------------------------------ evidence focus
export interface FocusDrawState {
  /** Bars shaded strongly (e.g. t−1 and t). */
  barIndexes: number[];
  /** Endpoint t: vertical event line with a time-axis label. */
  eventIndex: number;
  eventLabel: string;
}

class AxisLabel implements ISeriesPrimitiveAxisView {
  constructor(private readonly owner: { coord(): number | null; text(): string }, private readonly back: string, private readonly fore: string) {}
  coordinate() {
    return this.owner.coord() ?? -100;
  }
  text() {
    return this.owner.text();
  }
  textColor() {
    return this.fore;
  }
  backColor() {
    return this.back;
  }
  visible() {
    return this.owner.coord() !== null;
  }
}

/** Shades the evidence bars and draws the event line at t. One focus at a time; null clears it. */
export class EvidenceFocusLayer extends BasePrimitive {
  private state: FocusDrawState | null = null;
  private readonly views: readonly IPrimitivePaneView[];
  private readonly timeViews: readonly ISeriesPrimitiveAxisView[];
  private readonly none: readonly ISeriesPrimitiveAxisView[] = [];

  constructor() {
    super();
    const shade: IPrimitivePaneRenderer = { draw: () => {}, drawBackground: (t) => this.drawShade(t) };
    const line: IPrimitivePaneRenderer = { draw: (t) => this.drawLine(t) };
    this.views = [
      { zOrder: () => 'bottom', renderer: () => (this.state ? shade : null) },
      { zOrder: () => 'normal', renderer: () => (this.state ? line : null) },
    ];
    this.timeViews = [new AxisLabel({ coord: () => (this.state ? this.x(this.state.eventIndex) : null), text: () => this.state?.eventLabel ?? '' }, C.mark, C.ink950)];
  }
  set(state: FocusDrawState | null) {
    this.state = state;
    this.requestUpdate();
  }
  paneViews() {
    return this.views;
  }
  timeAxisViews() {
    return this.state ? this.timeViews : this.none;
  }
  private drawShade(target: Target) {
    const s = this.state;
    if (!s) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.fillStyle = withAlpha(C.mark, 0.16);
      for (const i of s.barIndexes) {
        const x = this.x(i);
        if (x === null) continue;
        const w = this.spacing(i);
        ctx.fillRect(x - w / 2, 0, w, mediaSize.height);
      }
    });
  }
  private drawLine(target: Target) {
    const s = this.state;
    const x = s ? this.x(s.eventIndex) : null;
    if (x === null) return;
    target.useBitmapCoordinateSpace(({ context: ctx, bitmapSize, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      ctx.strokeStyle = withAlpha(C.mark, 0.85);
      ctx.lineWidth = Math.max(1, Math.floor(hr));
      ctx.setLineDash([4 * vr, 4 * vr]);
      const px = Math.round(x * hr) + 0.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, bitmapSize.height);
      ctx.stroke();
      ctx.setLineDash([]);
    });
  }
}

// ------------------------------------------------------------------ hypothetical next close
export interface ScenarioDrawState {
  /** Logical index where the hypothetical bar is drawn: one to the right of the anchor. */
  index: number;
  anchorClose: number;
  assumed: number | null;
  label: string;
  dragging: boolean;
}

const HANDLE_R = 7;
const HIT_R = 14;

/**
 * Draws the hypothetical next bar as a dashed, hollow body from the anchor close to the assumed close, with a
 * draggable handle. It is attached to its own series and never touches the candle data.
 */
export class ScenarioLayer extends BasePrimitive {
  private state: ScenarioDrawState | null = null;
  private readonly views: readonly IPrimitivePaneView[];
  private readonly priceViews: readonly ISeriesPrimitiveAxisView[];
  private readonly none: readonly ISeriesPrimitiveAxisView[] = [];

  constructor(private readonly formatPrice: (p: number) => string) {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (t) => this.draw(t) };
    this.views = [{ zOrder: () => 'top', renderer: () => (this.state ? renderer : null) }];
    const owner = {
      coord: () => (this.state?.assumed != null ? this.y(this.state.assumed) : null),
      text: () => (this.state?.assumed != null ? this.formatPrice(this.state.assumed) : ''),
    };
    this.priceViews = [new AxisLabel(owner, C.warn, C.ink950)];
  }
  set(state: ScenarioDrawState | null) {
    this.state = state;
    this.requestUpdate();
  }
  get current(): ScenarioDrawState | null {
    return this.state;
  }
  paneViews() {
    return this.views;
  }
  priceAxisViews() {
    return this.state?.assumed != null ? this.priceViews : this.none;
  }
  /** Handle centre in pane coordinates, or null when it is off screen or there is no assumed price. */
  handlePoint(): { x: number; y: number } | null {
    const s = this.state;
    if (!s || s.assumed === null) return null;
    const x = this.x(s.index);
    const y = this.y(s.assumed);
    return x === null || y === null ? null : { x, y };
  }
  isNearHandle(x: number, y: number): boolean {
    const p = this.handlePoint();
    return !!p && Math.hypot(p.x - x, p.y - y) <= HIT_R;
  }
  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    const p = this.handlePoint();
    if (!p) return null;
    const d = Math.hypot(p.x - x, p.y - y);
    if (d > HIT_R) return null;
    return { externalId: 'scenario-handle', cursorStyle: 'ns-resize', zOrder: 'top', distance: d, hitTestPriority: 2 };
  }
  private draw(target: Target) {
    const s = this.state;
    if (!s) return;
    const x = this.x(s.index);
    const yAnchor = this.y(s.anchorClose);
    if (x === null || yAnchor === null) return;
    const yAssumed = s.assumed === null ? null : this.y(s.assumed);
    const w = Math.max(5, Math.min(18, this.spacing(s.index) * 0.7));
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      ctx.save();
      if (yAssumed !== null) {
        // Hollow, dashed body: reads as "not a real candle" at a glance.
        ctx.strokeStyle = C.warn;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        const top = Math.min(yAnchor, yAssumed);
        const h = Math.max(1, Math.abs(yAssumed - yAnchor));
        ctx.strokeRect(Math.round(x - w / 2) + 0.5, Math.round(top) + 0.5, Math.round(w), Math.round(h));
        ctx.setLineDash([]);
        // Handle.
        ctx.beginPath();
        ctx.arc(x, yAssumed, s.dragging ? HANDLE_R + 1.5 : HANDLE_R, 0, Math.PI * 2);
        ctx.fillStyle = C.bg;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x - 3, yAssumed - 2);
        ctx.lineTo(x + 3, yAssumed - 2);
        ctx.moveTo(x - 3, yAssumed + 2);
        ctx.lineTo(x + 3, yAssumed + 2);
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // Label above the hypothetical bar (below it when there is no room).
      const anchorY = yAssumed ?? yAnchor;
      ctx.font = `500 11px ${FONT}`;
      const text = s.label;
      const tw = ctx.measureText(text).width;
      const lx = Math.max(4, x - tw / 2 - 6);
      const ly = anchorY - 34 < 4 ? anchorY + 16 : anchorY - 30;
      ctx.fillStyle = withAlpha(C.ink950, 0.88);
      ctx.strokeStyle = withAlpha(C.warn, 0.6);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(lx, ly, tw + 12, 18, 4);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = C.warn;
      ctx.textBaseline = 'middle';
      ctx.fillText(text, lx + 6, ly + 9.5);
      ctx.restore();
    });
  }
}

export type AnnoTone = 'support' | 'resistance' | 'level' | 'bull' | 'bear' | 'note';
/** Resolved analyst annotation: logical bar indexes (may lie past the latest candle) and chart prices (pixels only). */
export type Annotation = (
  | { kind: 'circle'; a: number; b: number; top: number; bottom: number; tone: AnnoTone; label: string }
  | { kind: 'box'; a: number; b: number; low: number; high: number; tone: AnnoTone; label: string }
  | { kind: 'arrow'; i: number; price: number; up: boolean; tone: AnnoTone; label: string }
  | { kind: 'highlight'; a: number; b: number; tone: AnnoTone; label: string }
  | { kind: 'text'; i: number; price: number; tone: AnnoTone; label: string }
  | { kind: 'zone'; low: number; high: number; tone: AnnoTone; label: string }
  | { kind: 'trend'; a: number; pa: number; b: number; pb: number; tone: AnnoTone; label: string }
  | { kind: 'path'; pts: Array<{ i: number; price: number }>; tone: AnnoTone; label: string }
) & { key?: string };

export function toneColor(t: AnnoTone): string {
  return t === 'support' || t === 'bull' ? C.rise : t === 'resistance' || t === 'bear' ? C.fall : t === 'note' ? C.avg : C.mark;
}

function seedOf(text: string): number {
  let h = 7;
  for (let k = 0; k < text.length; k++) h = (h * 31 + text.charCodeAt(k)) % 997;
  return h / 997;
}

type Rect = { x: number; y: number; w: number; h: number };

/**
 * Ask Trace's marks, in a marker-pen style: rings that overshoot like a hand-drawn circle, boxes, arrows, notes,
 * zones, trend lines and dashed projection paths. New marks draw themselves in once; labels step aside when they
 * would cover each other.
 */
const SPOT_MS = 1500;

export class AnnotationLayer extends BasePrimitive {
  private items: Annotation[] = [];
  private born = new Map<string, number>();
  private bornOf: number[] = [];
  private placed: Rect[] = [];
  private spot: { a: number; b: number; t: number } | null = null;
  private readonly views: readonly IPrimitivePaneView[];

  /** A short spotlight on bars a..b: the rest of the chart dims, then everything settles back. */
  spotlight(a: number, b: number) {
    this.spot = { a, b, t: performance.now() };
    const tick = () => {
      this.requestUpdate();
      if (this.spot && performance.now() - this.spot.t < SPOT_MS) requestAnimationFrame(tick);
      else this.spot = null;
    };
    tick();
  }
  /** 0 → 1 → 0 over the spotlight's life. */
  private spotAlpha(): number {
    if (!this.spot) return 0;
    const k = (performance.now() - this.spot.t) / SPOT_MS;
    if (k >= 1) return 0;
    return k < 0.25 ? k / 0.25 : 1 - ((k - 0.25) / 0.75) ** 2;
  }
  private drawSpot(ctx: CanvasRenderingContext2D, w: number, h: number, front: boolean) {
    const s = this.spot;
    const alpha = this.spotAlpha();
    if (!s || alpha <= 0) return;
    const sp = this.span(s.a, s.b);
    if (!sp) return;
    const pad = 10;
    const x1 = Math.max(0, sp[0] - pad);
    const x2 = Math.min(w, sp[1] + pad);
    if (front) {
      ctx.fillStyle = `rgba(8, 9, 12, ${0.42 * alpha})`;
      ctx.fillRect(0, 0, x1, h);
      ctx.fillRect(x2, 0, w - x2, h);
      return;
    }
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, `rgba(198, 243, 106, ${0.13 * alpha})`);
    g.addColorStop(1, `rgba(198, 243, 106, ${0.03 * alpha})`);
    ctx.fillStyle = g;
    ctx.fillRect(x1, 0, x2 - x1, h);
  }

  constructor() {
    super();
    const back: IPrimitivePaneRenderer = { draw: () => {}, drawBackground: (t) => this.drawBack(t) };
    const front: IPrimitivePaneRenderer = { draw: (t) => this.drawFront(t) };
    this.views = [
      { zOrder: () => 'bottom', renderer: () => (this.items.length ? back : null) },
      { zOrder: () => 'top', renderer: () => (this.items.length ? front : null) },
    ];
  }
  /** What is drawn now (resolved indexes), for headless checks. */
  current(): readonly Annotation[] {
    return this.items;
  }
  set(items: Annotation[]) {
    const now = performance.now();
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const next = new Map<string, number>();
    let fresh = 0;
    this.bornOf = items.map((it) => {
      // A stable key (the AI's own spec) keeps a mark from replaying its entrance when only its indexes moved.
      const key = it.key ?? JSON.stringify(it);
      const t = this.born.get(key) ?? (reduce ? now - 2000 : now + 90 * fresh++);
      next.set(key, t);
      return t;
    });
    this.born = next;
    this.items = items;
    const until = now + 700 + 90 * fresh;
    const tick = () => {
      this.requestUpdate();
      if (performance.now() < until) requestAnimationFrame(tick);
    };
    tick();
  }
  paneViews() {
    return this.views;
  }
  private progress(k: number): number {
    const t = Math.min(1, Math.max(0, (performance.now() - (this.bornOf[k] ?? 0)) / 600));
    return 1 - (1 - t) ** 3;
  }
  private span(a: number, b: number): [number, number] | null {
    const xa = this.x(a);
    const xb = this.x(b);
    if (xa === null || xb === null) return null;
    const half = this.spacing(Math.min(a, b)) / 2;
    return [Math.min(xa, xb) - half, Math.max(xa, xb) + half];
  }
  private drawBack(target: Target) {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      this.drawSpot(ctx, mediaSize.width, mediaSize.height, false);
      this.items.forEach((it, k) => {
        const p = this.progress(k);
        const col = toneColor(it.tone);
        if (it.kind === 'highlight') {
          const sp = this.span(it.a, it.b);
          if (!sp) return;
          const g = ctx.createLinearGradient(0, 0, 0, mediaSize.height);
          g.addColorStop(0, withAlpha(col, 0.2 * p));
          g.addColorStop(1, withAlpha(col, 0.04 * p));
          ctx.fillStyle = g;
          ctx.fillRect(sp[0], 0, sp[1] - sp[0], mediaSize.height);
        } else if (it.kind === 'zone') {
          const y1 = this.y(it.high);
          const y2 = this.y(it.low);
          if (y1 === null || y2 === null) return;
          ctx.fillStyle = withAlpha(col, 0.12 * p);
          ctx.fillRect(0, y1, mediaSize.width * p, Math.max(2, y2 - y1));
          ctx.strokeStyle = withAlpha(col, 0.6 * p);
          ctx.setLineDash([6, 4]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(0, y1);
          ctx.lineTo(mediaSize.width * p, y1);
          ctx.moveTo(0, y2);
          ctx.lineTo(mediaSize.width * p, y2);
          ctx.stroke();
          ctx.setLineDash([]);
        } else if (it.kind === 'box') {
          const sp = this.span(it.a, it.b);
          const y1 = this.y(it.high);
          const y2 = this.y(it.low);
          if (!sp || y1 === null || y2 === null) return;
          ctx.fillStyle = withAlpha(col, 0.13 * p);
          ctx.beginPath();
          ctx.roundRect(sp[0] - 3, y1 - 4, sp[1] - sp[0] + 6, y2 - y1 + 8, 6);
          ctx.fill();
        }
      });
    });
  }
  private drawFront(target: Target) {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      this.drawSpot(ctx, mediaSize.width, mediaSize.height, true);
      this.placed = [];
      ctx.font = `600 11px ${FONT}`;
      ctx.textBaseline = 'middle';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      this.items.forEach((it, k) => {
        const p = this.progress(k);
        if (p <= 0) return;
        const col = toneColor(it.tone);
        ctx.strokeStyle = col;
        ctx.fillStyle = col;
        ctx.globalAlpha = Math.min(1, p * 1.5);
        if (it.kind === 'circle') this.ring(ctx, it, col, p, mediaSize.width);
        else if (it.kind === 'box') {
          const sp = this.span(it.a, it.b);
          const y1 = this.y(it.high);
          const y2 = this.y(it.low);
          if (!sp || y1 === null || y2 === null) return;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.roundRect(sp[0] - 3, y1 - 4, (sp[1] - sp[0] + 6) * p, y2 - y1 + 8, 6);
          ctx.stroke();
          if (it.label) this.pill(ctx, it.label, sp[0] - 3, y1 - 17, col, mediaSize.width, 'left');
        } else if (it.kind === 'arrow') {
          const x = this.x(it.i);
          const y = this.y(it.price);
          if (x === null || y === null) return;
          const d = it.up ? 1 : -1;
          const tip = y + d * 8;
          const tail = tip + d * 34 * p;
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.moveTo(x, tail);
          ctx.quadraticCurveTo(x + 6, (tip + tail) / 2, x, tip + d * 6);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(x, tip);
          ctx.lineTo(x - 7, tip + d * 10);
          ctx.lineTo(x + 7, tip + d * 10);
          ctx.closePath();
          ctx.fill();
          if (it.label) this.pill(ctx, it.label, x, tail + d * 13, col, mediaSize.width, 'center');
        } else if (it.kind === 'trend' || it.kind === 'path') {
          const pts = (it.kind === 'trend' ? [{ i: it.a, price: it.pa }, { i: it.b, price: it.pb }] : it.pts)
            .map((q) => [this.x(q.i), this.y(q.price)] as const)
            .filter((q): q is readonly [number, number] => q[0] !== null && q[1] !== null);
          if (pts.length < 2) return;
          ctx.lineWidth = it.kind === 'trend' ? 2.2 : 2.4;
          if (it.kind === 'path') ctx.setLineDash([7, 6]);
          // Reveal along the route.
          const n = pts.length - 1;
          const upto = p * n;
          ctx.beginPath();
          ctx.moveTo(...pts[0]!);
          for (let s = 1; s <= n; s++) {
            const [x0, y0] = pts[s - 1]!;
            const [x1, y1] = pts[s]!;
            const f = Math.max(0, Math.min(1, upto - (s - 1)));
            if (f <= 0) break;
            if (it.kind === 'path' && s < n) {
              const [x2, y2] = pts[s + 1]!;
              ctx.quadraticCurveTo(x1, y1, x0 + (((x1 + x2) / 2) - x0) * f, y0 + (((y1 + y2) / 2) - y0) * f);
            } else ctx.lineTo(x0 + (x1 - x0) * f, y0 + (y1 - y0) * f);
          }
          ctx.stroke();
          ctx.setLineDash([]);
          const [ex, ey] = pts[pts.length - 1]!;
          if (p >= 1) {
            ctx.beginPath();
            ctx.arc(ex, ey, 4, 0, Math.PI * 2);
            ctx.fill();
          }
          if (it.label) this.pill(ctx, it.label, ex, ey - 16, col, mediaSize.width, 'center');
        } else if (it.kind === 'highlight' && it.label) {
          const sp = this.span(it.a, it.b);
          if (sp) this.pill(ctx, it.label, sp[0], 14, col, mediaSize.width, 'left');
        } else if (it.kind === 'zone' && it.label) {
          const y1 = this.y(it.high);
          if (y1 !== null) this.pill(ctx, it.label, 10, y1 + 12, col, mediaSize.width, 'left');
        } else if (it.kind === 'text') {
          const x = this.x(it.i);
          const y = this.y(it.price);
          if (x !== null && y !== null) this.pill(ctx, it.label, x, y - 16, col, mediaSize.width, 'center');
        }
        ctx.globalAlpha = 1;
      });
    });
  }
  /** A marker-pen ring around candles: slightly uneven, tilted, and overshooting its start like a hand drawing. */
  private ring(ctx: CanvasRenderingContext2D, it: Extract<Annotation, { kind: 'circle' }>, col: string, p: number, width: number) {
    const sp = this.span(it.a, it.b);
    const yt = this.y(it.top);
    const yb = this.y(it.bottom);
    if (!sp || yt === null || yb === null) return;
    const cx = (sp[0] + sp[1]) / 2;
    const cy = (yt + yb) / 2;
    const rx = Math.max(14, (sp[1] - sp[0]) / 2 + 10);
    const ry = Math.max(16, Math.abs(yb - yt) / 2 + 12);
    const seed = seedOf(it.label + it.a);
    const start = -Math.PI / 2 - 0.5 + seed;
    const sweep = (Math.PI * 2 + 0.45) * p;
    const tilt = -0.06 + seed * 0.12;
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    const steps = 64;
    for (let s = 0; s <= steps; s++) {
      const th = start + (sweep * s) / steps;
      const wob = 1 + 0.045 * Math.sin(3 * th + seed * 9) + 0.025 * Math.sin(5 * th + seed * 4) + 0.05 * (s / steps);
      const ex = rx * wob * Math.cos(th);
      const ey = ry * wob * Math.sin(th);
      const x = cx + ex * Math.cos(tilt) - ey * Math.sin(tilt);
      const y = cy + ex * Math.sin(tilt) + ey * Math.cos(tilt);
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    if (it.label) this.pill(ctx, it.label, cx + rx * 0.7 + 4, cy - ry - 6, col, width, 'left');
  }
  private pill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, col: string, maxW: number, align: 'left' | 'center') {
    const w = ctx.measureText(text).width + 14;
    const h = 20;
    let left = align === 'center' ? x - w / 2 : x;
    left = Math.max(4, Math.min(maxW - w - 4, left));
    let top = y - h / 2;
    for (let tries = 0; tries < 6; tries++) {
      const hit = this.placed.find((r) => left < r.x + r.w && left + w > r.x && top < r.y + r.h && top + h > r.y);
      if (!hit) break;
      top = hit.y + hit.h + 3;
    }
    this.placed.push({ x: left, y: top, w, h });
    const a = ctx.globalAlpha;
    ctx.fillStyle = withAlpha(C.ink950, 0.9);
    ctx.strokeStyle = withAlpha(col, 0.75);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(left, top, w, h, 10);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = col;
    ctx.textAlign = 'left';
    ctx.fillText(text, left + 7, top + h / 2 + 0.5);
    ctx.globalAlpha = a;
  }
}

// ------------------------------------------------------------------------------------------------ the person's drawings

export type UserColor = 'bull' | 'bear' | 'mark' | 'ink';
/** A chart point: fractional logical bar index and price, so drawings move with every scroll and zoom. */
/** A point on screen: fractional bar index (in the loaded bars) and price. What the layer draws. */
export type UserPt = { l: number; p: number };
/**
 * A point as it is stored: pinned to a candle id (o = offset in candles from it, fractional; past the latest candle
 * for projections) and a price. Indexes move whenever older history loads or the page reloads; candle ids do not.
 */
export type DrawPt = { id: string; o: number; p: number };
export type ShapeOf<P> = (
  | {
      id: string;
      kind: 'pen';
      color: UserColor;
      pts: P[];
      /** How the stroke reads (see draw/recognize.ts); 'head' is the arrowhead of the stroke before it. */
      form?: 'loop' | 'arrow' | 'line' | 'path' | 'head';
      tip?: number;
      keys?: number[];
      dir?: 'up' | 'down' | 'right' | 'left';
    }
  | { id: string; kind: 'hline'; color: UserColor; a: P }
  | { id: string; kind: 'trend' | 'arrow' | 'box' | 'circle'; color: UserColor; a: P; b: P }
) & { hidden?: boolean };
/** Stored drawings (anchored to candle ids). */
export type UserShape = ShapeOf<DrawPt>;
/** Drawings resolved to the current bar indexes, ready to paint. */
export type ScreenShape = ShapeOf<UserPt>;

export function userColor(c: UserColor): string {
  return c === 'bull' ? C.rise : c === 'bear' ? C.fall : c === 'mark' ? C.mark : C.ink100;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** The person's own pen strokes and shapes, plus the one being drawn right now. */
export class UserDrawLayer extends BasePrimitive {
  private items: ScreenShape[] = [];
  private draft: ScreenShape | null = null;
  private hover: string | null = null;
  private fmt: (p: number) => string = (p) => p.toFixed(2);
  private readonly views: readonly IPrimitivePaneView[];

  constructor() {
    super();
    const r: IPrimitivePaneRenderer = { draw: (t) => this.draw(t) };
    this.views = [{ zOrder: () => 'top', renderer: () => (this.items.length || this.draft ? r : null) }];
  }
  set(items: ScreenShape[], draft: ScreenShape | null, hover: string | null, fmt: (p: number) => string) {
    this.items = items;
    this.draft = draft;
    this.hover = hover;
    this.fmt = fmt;
    this.requestUpdate();
  }
  paneViews() {
    return this.views;
  }
  private px(pt: UserPt): [number, number] | null {
    const x = this.x(pt.l);
    const y = this.y(pt.p);
    return x === null || y === null ? null : [x, y];
  }
  /** The drawing under a pointer (8 px tolerance), newest first. */
  hit(x: number, y: number): string | null {
    for (let k = this.items.length - 1; k >= 0; k--) {
      const s = this.items[k]!;
      if (s.hidden) continue;
      if (s.kind === 'hline') {
        const yy = this.y(s.a.p);
        if (yy !== null && Math.abs(yy - y) <= 8) return s.id;
        continue;
      }
      if (s.kind === 'pen') {
        const pts = s.pts.map((p) => this.px(p)).filter((p): p is [number, number] => p !== null);
        for (let i = 1; i < pts.length; i++) if (segDist(x, y, ...pts[i - 1]!, ...pts[i]!) <= 8) return s.id;
        continue;
      }
      const a = this.px(s.a);
      const b = this.px(s.b);
      if (!a || !b) continue;
      if (s.kind === 'trend' || s.kind === 'arrow') {
        if (segDist(x, y, ...a, ...b) <= 8) return s.id;
      } else {
        const [x1, x2] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
        const [y1, y2] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
        if (x >= x1 - 8 && x <= x2 + 8 && y >= y1 - 8 && y <= y2 + 8) return s.id;
      }
    }
    return null;
  }
  private draw(target: Target) {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const s of this.items) if (!s.hidden) this.shape(ctx, s, mediaSize.width, s.id === this.hover ? 'hover' : 'normal');
      if (this.draft) this.shape(ctx, this.draft, mediaSize.width, 'draft');
    });
  }
  private shape(ctx: CanvasRenderingContext2D, s: ScreenShape, width: number, state: 'normal' | 'hover' | 'draft') {
    const col = userColor(s.color);
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.globalAlpha = state === 'draft' ? 0.8 : 1;
    ctx.lineWidth = state === 'hover' ? 4 : 2.2;
    if (state === 'hover') ctx.setLineDash([6, 4]);
    if (s.kind === 'pen') {
      const pts = s.pts.map((p) => this.px(p)).filter((p): p is [number, number] => p !== null);
      if (pts.length) {
        ctx.beginPath();
        ctx.moveTo(...pts[0]!);
        for (let i = 1; i < pts.length - 1; i++) {
          const [x1, y1] = pts[i]!;
          const [x2, y2] = pts[i + 1]!;
          ctx.quadraticCurveTo(x1, y1, (x1 + x2) / 2, (y1 + y2) / 2);
        }
        ctx.lineTo(...pts[pts.length - 1]!);
        ctx.stroke();
      }
    } else if (s.kind === 'hline') {
      const y = this.y(s.a.p);
      if (y !== null) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
        this.tag(ctx, this.fmt(s.a.p), width - 6, y, col);
      }
    } else {
      const a = this.px(s.a);
      const b = this.px(s.b);
      if (a && b) {
        if (s.kind === 'box') {
          ctx.globalAlpha *= 0.14;
          ctx.fillRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
          ctx.globalAlpha = state === 'draft' ? 0.8 : 1;
          ctx.strokeRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
        } else if (s.kind === 'circle') {
          ctx.beginPath();
          ctx.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.max(2, Math.abs(b[0] - a[0]) / 2), Math.max(2, Math.abs(b[1] - a[1]) / 2), 0, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(...a);
          ctx.lineTo(...b);
          ctx.stroke();
          if (s.kind === 'arrow') {
            const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(...b);
            ctx.lineTo(b[0] - 13 * Math.cos(ang - 0.42), b[1] - 13 * Math.sin(ang - 0.42));
            ctx.lineTo(b[0] - 13 * Math.cos(ang + 0.42), b[1] - 13 * Math.sin(ang + 0.42));
            ctx.closePath();
            ctx.fill();
          } else {
            for (const [x, y] of [a, b]) {
              ctx.beginPath();
              ctx.arc(x, y, 3, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
      }
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }
  private tag(ctx: CanvasRenderingContext2D, text: string, right: number, y: number, col: string) {
    ctx.font = `600 11px ${FONT}`;
    const w = ctx.measureText(text).width + 12;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.roundRect(right - w, y - 9, w, 18, 5);
    ctx.fill();
    ctx.fillStyle = C.ink950;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(text, right - w + 6, y + 0.5);
  }
}

// ------------------------------------------------------------------ echoes
/** Colours for up to three echoes (the validated overlay slots), and the "now" window in the brand mark. */
export const ECHO_COLORS = ['#338ced', '#e24d8b', '#9887ef'] as const;

export interface EchoDraw {
  /** Index of the latest candle and its close: where every "what came next" path starts. */
  anchor: number;
  base: number;
  /** The latest window being matched. */
  now: { a: number; b: number };
  echoes: Array<{ a: number; b: number; ratios: number[]; color: string; label: string; end: string; selected: boolean }>;
}

/**
 * Echoes: the past windows shaped most like the latest one (a bracket under each, and under "now"), and what came
 * after each, replayed from the latest close as a faint dashed path. History, not a forecast.
 */
export class EchoLayer extends BasePrimitive {
  private state: EchoDraw | null = null;
  private readonly views: readonly IPrimitivePaneView[];
  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (t) => this.draw(t) };
    this.views = [{ zOrder: () => 'top', renderer: () => (this.state ? renderer : null) }];
  }
  set(state: EchoDraw | null) {
    this.state = state;
    this.requestUpdate();
  }
  paneViews() {
    return this.views;
  }
  private draw(target: Target) {
    const s = this.state;
    if (!s) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.save();
      ctx.font = `500 10px ${FONT}`;
      ctx.textBaseline = 'middle';
      const bottom = mediaSize.height - 10;
      const bracket = (a: number, b: number, color: string, label: string, strong: boolean) => {
        const x0 = this.x(a);
        const x1 = this.x(b);
        if (x0 === null || x1 === null || x1 < 0 || x0 > mediaSize.width) return;
        ctx.fillStyle = withAlpha(color, strong ? 0.05 : 0.04);
        ctx.fillRect(x0, 0, Math.max(1, x1 - x0), bottom - 8);
        ctx.strokeStyle = color;
        ctx.lineWidth = strong ? 2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x0, bottom - 5);
        ctx.lineTo(x0, bottom);
        ctx.lineTo(x1, bottom);
        ctx.lineTo(x1, bottom - 5);
        ctx.stroke();
        const w = ctx.measureText(label).width;
        const cx = Math.min(Math.max((x0 + x1) / 2, w / 2 + 4), mediaSize.width - w / 2 - 4);
        ctx.fillStyle = C.bg;
        ctx.fillRect(cx - w / 2 - 3, bottom - 14, w + 6, 12);
        ctx.fillStyle = color;
        ctx.fillText(label, cx - w / 2, bottom - 8);
      };
      bracket(s.now.a, s.now.b, C.mark, 'Now', true);
      for (const e of s.echoes) bracket(e.a, e.b, e.color, e.label, e.selected);

      for (const e of s.echoes) {
        ctx.strokeStyle = withAlpha(e.color, e.selected ? 0.95 : 0.7);
        ctx.lineWidth = e.selected ? 2 : 1.5;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        let last: [number, number] | null = null;
        e.ratios.forEach((r, j) => {
          const x = this.x(s.anchor + j);
          const y = this.y(s.base * r);
          if (x === null || y === null) return;
          if (last) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          last = [x, y];
        });
        ctx.stroke();
        ctx.setLineDash([]);
        const tip = last as [number, number] | null;
        if (tip) {
          ctx.fillStyle = e.color;
          ctx.beginPath();
          ctx.arc(tip[0], tip[1], 3, 0, Math.PI * 2);
          ctx.fill();
          const t = `${e.label} ${e.end}`;
          const w = ctx.measureText(t).width;
          const tx = Math.min(tip[0] + 6, mediaSize.width - w - 6);
          ctx.fillStyle = withAlpha(C.bg, 0.85);
          ctx.fillRect(tx - 3, tip[1] - 7, w + 6, 14);
          ctx.fillStyle = e.color;
          ctx.fillText(t, tx, tip[1]);
        }
      }
      ctx.restore();
    });
  }
}
