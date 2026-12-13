// The display list: what the core asks a renderer to draw, in CSS pixels. Nine primitive kinds, no canvas or DOM
// types. The browser renderer (render/canvas.ts) paints them on a 2D canvas; a Flutter port paints the same list
// with a CustomPainter. Candles and histograms are batched in typed arrays so a frame with thousands of candles
// costs one primitive, not thousands of objects.

export type Prim =
  | { k: 'rect'; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; lw?: number; r?: number }
  | { k: 'line'; x1: number; y1: number; x2: number; y2: number; stroke: string; lw?: number; dash?: number[]; crisp?: boolean }
  | { k: 'poly'; pts: number[]; stroke?: string; fill?: string; lw?: number; dash?: number[]; close?: boolean }
  | { k: 'text'; x: number; y: number; text: string; font: string; fill: string; align?: 'left' | 'center' | 'right'; base?: 'top' | 'middle' | 'bottom'; bg?: string; pad?: number; r?: number }
  | { k: 'ellipse'; cx: number; cy: number; rx: number; ry: number; stroke?: string; fill?: string; lw?: number; dash?: number[] }
  | { k: 'candles'; n: number; x: Float64Array; o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; w: number; up: string; down: string; flat: string }
  | { k: 'hist'; n: number; x: Float64Array; y: Float64Array; base: number; w: number; colors: string[]; colorIdx: Uint8Array }
  | { k: 'hatch'; x: number; y: number; w: number; h: number; color: string; bg?: string }
  | { k: 'clip'; x: number; y: number; w: number; h: number }
  | { k: 'unclip' }
  /** Escape hatch for host layers that paint themselves (web only): the renderer hands over its native context. A
   *  port to another platform skips it or offers its own equivalent; the chart's own drawing never uses it. */
  | { k: 'custom'; draw: (ctx: unknown, px: { dpr: number }) => void };

/** Collects primitives. The model and plug-in layers draw through this, never through a canvas. */
export class Painter {
  readonly prims: Prim[] = [];
  push(p: Prim): void {
    this.prims.push(p);
  }
  rect(x: number, y: number, w: number, h: number, fill?: string, stroke?: string, lw?: number, r?: number): void {
    this.prims.push({ k: 'rect', x, y, w, h, ...(fill ? { fill } : {}), ...(stroke ? { stroke } : {}), ...(lw ? { lw } : {}), ...(r ? { r } : {}) });
  }
  line(x1: number, y1: number, x2: number, y2: number, stroke: string, lw = 1, dash?: number[], crisp = false): void {
    this.prims.push({ k: 'line', x1, y1, x2, y2, stroke, lw, ...(dash ? { dash } : {}), ...(crisp ? { crisp } : {}) });
  }
  poly(pts: number[], o: { stroke?: string; fill?: string; lw?: number; dash?: number[]; close?: boolean }): void {
    if (pts.length >= 4) this.prims.push({ k: 'poly', pts, ...o });
  }
  text(x: number, y: number, text: string, font: string, fill: string, o: { align?: 'left' | 'center' | 'right'; base?: 'top' | 'middle' | 'bottom'; bg?: string; pad?: number; r?: number } = {}): void {
    this.prims.push({ k: 'text', x, y, text, font, fill, ...o });
  }
  ellipse(cx: number, cy: number, rx: number, ry: number, o: { stroke?: string; fill?: string; lw?: number; dash?: number[] }): void {
    this.prims.push({ k: 'ellipse', cx, cy, rx, ry, ...o });
  }
  clip(x: number, y: number, w: number, h: number): void {
    this.prims.push({ k: 'clip', x, y, w, h });
  }
  unclip(): void {
    this.prims.push({ k: 'unclip' });
  }
  custom(draw: (ctx: unknown, px: { dpr: number }) => void): void {
    this.prims.push({ k: 'custom', draw });
  }
}

/** Measures text width in CSS pixels; supplied by the renderer, so the core never touches a canvas. */
export type MeasureText = (text: string, font: string) => number;
