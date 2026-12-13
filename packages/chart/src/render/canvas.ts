// Canvas 2D renderer: paints the core's display list. Two stacked canvases: "base" (candles, axes, everything that
// changes with data or the view) and "overlay" (crosshair, legend, status), so moving the pointer redraws only the
// cheap layer. Sizes follow devicePixelRatio and lines are snapped to device pixels, so 1 px is 1 px on any screen.
// This file is the only place that knows about canvases; a Flutter port replaces it with a CustomPainter.
import type { Prim } from '../core/scene.ts';

export class CanvasRenderer {
  readonly root: HTMLDivElement;
  private readonly base: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly bctx: CanvasRenderingContext2D;
  private readonly octx: CanvasRenderingContext2D;
  private readonly measureCtx: CanvasRenderingContext2D;
  private readonly widths = new Map<string, number>();
  private dpr = 1;
  private w = 0;
  private h = 0;

  constructor(container: HTMLElement) {
    const doc = container.ownerDocument;
    this.root = doc.createElement('div');
    this.root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent;outline:none;';
    this.root.tabIndex = 0;
    this.root.setAttribute('role', 'img');
    this.root.setAttribute('aria-roledescription', 'price chart');
    const mk = () => {
      const c = doc.createElement('canvas');
      c.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block;';
      this.root.appendChild(c);
      return c;
    };
    this.base = mk();
    this.overlay = mk();
    this.bctx = this.base.getContext('2d')!;
    this.octx = this.overlay.getContext('2d')!;
    this.measureCtx = doc.createElement('canvas').getContext('2d')!;
    container.appendChild(this.root);
  }

  /** The element that receives input (the overlay sits on top). */
  get inputElement(): HTMLElement {
    return this.root;
  }

  /** Text width in CSS px, cached per font+text (axis labels repeat every frame). */
  measure = (text: string, font: string): number => {
    const key = `${font}|${text}`;
    let w = this.widths.get(key);
    if (w === undefined) {
      this.measureCtx.font = font;
      w = this.measureCtx.measureText(text).width;
      if (this.widths.size > 4000) this.widths.clear();
      this.widths.set(key, w);
    }
    return w;
  };

  /** Resizes the backing stores. Returns false when nothing changed. */
  resize(w: number, h: number, dpr: number): boolean {
    const W = Math.max(0, Math.floor(w));
    const H = Math.max(0, Math.floor(h));
    if (W === this.w && H === this.h && dpr === this.dpr) return false;
    this.w = W;
    this.h = H;
    this.dpr = dpr;
    for (const c of [this.base, this.overlay]) {
      c.width = Math.max(1, Math.round(W * dpr));
      c.height = Math.max(1, Math.round(H * dpr));
    }
    return true;
  }

  render(layer: 'base' | 'overlay', prims: readonly Prim[]): void {
    const ctx = layer === 'base' ? this.bctx : this.octx;
    const d = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.setTransform(d, 0, 0, d, 0, 0);
    for (const p of prims) this.draw(ctx, p);
  }

  /** PNG of both layers (for "save chart image"). */
  toCanvas(): HTMLCanvasElement {
    const c = this.root.ownerDocument.createElement('canvas');
    c.width = this.base.width;
    c.height = this.base.height;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(this.base, 0, 0);
    ctx.drawImage(this.overlay, 0, 0);
    return c;
  }

  destroy(): void {
    this.widths.clear();
    for (const c of [this.base, this.overlay]) {
      c.width = 0;
      c.height = 0;
    }
    this.root.remove();
  }

  // ---------------------------------------------------------------------------------------------- primitives

  /** Snaps a coordinate to the centre of a device pixel for a 1-device-pixel line. */
  private crisp(v: number): number {
    const d = this.dpr;
    return (Math.round(v * d - 0.5) + 0.5) / d;
  }

  private draw(ctx: CanvasRenderingContext2D, p: Prim): void {
    switch (p.k) {
      case 'rect': {
        if (p.r) {
          ctx.beginPath();
          ctx.roundRect(p.x, p.y, p.w, p.h, p.r);
          if (p.fill) {
            ctx.fillStyle = p.fill;
            ctx.fill();
          }
          if (p.stroke) {
            ctx.strokeStyle = p.stroke;
            ctx.lineWidth = p.lw ?? 1;
            ctx.stroke();
          }
        } else {
          if (p.fill) {
            ctx.fillStyle = p.fill;
            ctx.fillRect(p.x, p.y, p.w, p.h);
          }
          if (p.stroke) {
            ctx.strokeStyle = p.stroke;
            ctx.lineWidth = p.lw ?? 1;
            ctx.strokeRect(p.x, p.y, p.w, p.h);
          }
        }
        return;
      }
      case 'line': {
        ctx.beginPath();
        const thin = p.crisp && (p.lw ?? 1) <= 1;
        const x1 = thin && p.x1 === p.x2 ? this.crisp(p.x1) : p.x1;
        const x2 = thin && p.x1 === p.x2 ? this.crisp(p.x2) : p.x2;
        const y1 = thin && p.y1 === p.y2 ? this.crisp(p.y1) : p.y1;
        const y2 = thin && p.y1 === p.y2 ? this.crisp(p.y2) : p.y2;
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = thin ? 1 / this.dpr : (p.lw ?? 1);
        ctx.setLineDash(p.dash ?? []);
        ctx.stroke();
        ctx.setLineDash([]);
        return;
      }
      case 'poly': {
        const pts = p.pts;
        ctx.beginPath();
        ctx.moveTo(pts[0]!, pts[1]!);
        for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i]!, pts[i + 1]!);
        if (p.close) ctx.closePath();
        if (p.fill) {
          ctx.fillStyle = p.fill;
          ctx.fill();
        }
        if (p.stroke) {
          ctx.strokeStyle = p.stroke;
          ctx.lineWidth = p.lw ?? 1;
          ctx.lineJoin = 'round';
          ctx.setLineDash(p.dash ?? []);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        return;
      }
      case 'text': {
        ctx.font = p.font;
        ctx.textAlign = p.align ?? 'left';
        ctx.textBaseline = p.base ?? 'alphabetic';
        if (p.bg) {
          const w = this.measure(p.text, p.font);
          const pad = p.pad ?? 3;
          const size = parseFloat(/(\d+(?:\.\d+)?)px/.exec(p.font)?.[1] ?? '12');
          const x = p.align === 'center' ? p.x - w / 2 : p.align === 'right' ? p.x - w : p.x;
          const y = p.base === 'top' ? p.y : p.base === 'bottom' ? p.y - size : p.base === 'middle' ? p.y - size / 2 : p.y - size * 0.8;
          ctx.fillStyle = p.bg;
          ctx.beginPath();
          ctx.roundRect(x - pad, y - pad / 2 - 1, w + pad * 2, size + pad + 2, p.r ?? 0);
          ctx.fill();
        }
        ctx.fillStyle = p.fill;
        ctx.fillText(p.text, p.x, p.y);
        return;
      }
      case 'ellipse': {
        ctx.beginPath();
        ctx.ellipse(p.cx, p.cy, Math.max(0.5, p.rx), Math.max(0.5, p.ry), 0, 0, Math.PI * 2);
        if (p.fill) {
          ctx.fillStyle = p.fill;
          ctx.fill();
        }
        if (p.stroke) {
          ctx.strokeStyle = p.stroke;
          ctx.lineWidth = p.lw ?? 1;
          ctx.setLineDash(p.dash ?? []);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        return;
      }
      case 'candles':
        this.candles(ctx, p);
        return;
      case 'hist': {
        const d = this.dpr;
        const bw = Math.max(1, Math.round(p.w * d)) / d;
        for (let c = 0; c < p.colors.length; c++) {
          ctx.fillStyle = p.colors[c]!;
          ctx.beginPath();
          for (let i = 0; i < p.n; i++) {
            if (p.colorIdx[i] !== c) continue;
            const x = Math.round((p.x[i]! - bw / 2) * d) / d;
            ctx.rect(x, p.y[i]!, bw, Math.max(1 / d, p.base - p.y[i]!));
          }
          ctx.fill();
        }
        return;
      }
      case 'hatch': {
        ctx.save();
        ctx.beginPath();
        ctx.rect(p.x, p.y, p.w, p.h);
        ctx.clip();
        if (p.bg) {
          ctx.fillStyle = p.bg;
          ctx.fillRect(p.x, p.y, p.w, p.h);
        }
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 1;
        ctx.globalAlpha = 0.35;
        ctx.beginPath();
        for (let x = p.x - p.h; x < p.x + p.w; x += 8) {
          ctx.moveTo(x, p.y + p.h);
          ctx.lineTo(x + p.h, p.y);
        }
        ctx.stroke();
        ctx.restore();
        return;
      }
      case 'clip':
        ctx.save();
        ctx.beginPath();
        ctx.rect(p.x, p.y, p.w, p.h);
        ctx.clip();
        return;
      case 'unclip':
        ctx.restore();
        return;
      case 'custom':
        ctx.save();
        try {
          p.draw(ctx, { dpr: this.dpr });
        } catch (err) {
          // A host layer must never break the chart's own paint.
          console.error(err);
        }
        ctx.restore();
        return;
    }
  }

  /** Candles in device pixels: odd body widths so the wick sits exactly in the middle; one fill per colour. */
  private candles(ctx: CanvasRenderingContext2D, p: Extract<Prim, { k: 'candles' }>): void {
    const d = this.dpr;
    let bw = Math.max(1, Math.floor(p.w * d));
    if (bw > 2 && bw % 2 === 0) bw -= 1;
    const wick = Math.max(1, Math.floor(d));
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (const kind of [1, -1, 0] as const) {
      ctx.fillStyle = kind === 1 ? p.up : kind === -1 ? p.down : p.flat;
      ctx.beginPath();
      for (let i = 0; i < p.n; i++) {
        const o = p.o[i]!;
        const c = p.c[i]!;
        // y grows downwards: a close above the open has the smaller y.
        const k = c < o ? 1 : c > o ? -1 : 0;
        if (k !== kind) continue;
        const cx = Math.round(p.x[i]! * d);
        const top = Math.round(Math.min(o, c) * d);
        const bot = Math.round(Math.max(o, c) * d);
        const hi = Math.round(p.h[i]! * d);
        const lo = Math.round(p.l[i]! * d);
        ctx.rect(cx - Math.floor(wick / 2), hi, wick, Math.max(1, lo - hi));
        if (bw > 1) ctx.rect(cx - Math.floor(bw / 2), top, bw, Math.max(1, bot - top));
      }
      ctx.fill();
    }
    ctx.restore();
  }
}
