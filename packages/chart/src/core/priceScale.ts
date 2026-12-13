// Vertical mapping for one pane: price ↔ y, auto-fit to the visible data with margins, "nice" tick values, and a
// manual mode when the person drags the axis. Pure math.

export class PriceScale {
  top = 0;
  height = 0;
  min = 0;
  max = 1;
  /** auto: fitted to the visible data on every frame. manual: kept where the person dragged it. */
  mode: 'auto' | 'manual' = 'auto';
  /** Fixed range (for example RSI 0–100); auto-fit is skipped. */
  fixed: { min: number; max: number } | null = null;
  marginTop = 0.1;
  marginBottom = 0.08;

  yOf(price: number): number {
    return this.top + ((this.max - price) / (this.max - this.min)) * this.height;
  }

  priceAt(y: number): number {
    return this.max - ((y - this.top) / this.height) * (this.max - this.min);
  }

  /** Fits [lo, hi] with the margins. A flat range is widened so a single price still sits mid-pane. */
  fit(lo: number, hi: number): void {
    if (this.fixed) {
      this.min = this.fixed.min;
      this.max = this.fixed.max;
      return;
    }
    if (this.mode === 'manual') return;
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
    if (hi - lo <= Math.abs(hi) * 1e-9) {
      const pad = Math.abs(hi) * 0.01 || 1;
      lo -= pad;
      hi += pad;
    }
    const span = hi - lo;
    const usable = Math.max(0.1, 1 - this.marginTop - this.marginBottom);
    const full = span / usable;
    this.max = hi + full * this.marginTop;
    this.min = this.max - full;
  }

  /** Stretches (factor > 1 = taller candles) around the middle; switches to manual. */
  stretch(factor: number): void {
    if (this.fixed || !Number.isFinite(factor) || factor <= 0) return;
    const mid = (this.max + this.min) / 2;
    const half = (this.max - this.min) / 2 / factor;
    if (!(half > 0)) return;
    this.min = mid - half;
    this.max = mid + half;
    this.mode = 'manual';
  }

  /** Moves the range by dy pixels (manual mode only). */
  shift(dy: number): void {
    if (this.mode !== 'manual' || !this.height) return;
    const d = (dy / this.height) * (this.max - this.min);
    this.min += d;
    this.max += d;
  }

  reset(): void {
    this.mode = 'auto';
  }

  /** Tick values spaced at least `minPx` apart. */
  ticks(minPx = 44): number[] {
    if (!(this.height > 0) || !(this.max > this.min)) return [];
    const step = niceStep((this.max - this.min) / Math.max(1, Math.floor(this.height / minPx)));
    const out: number[] = [];
    const start = Math.ceil(this.min / step) * step;
    for (let v = start, i = 0; v <= this.max && i < 200; v = start + ++i * step) out.push(Number(v.toPrecision(12)));
    return out;
  }
}

/** The smallest of 1, 2, 2.5, 5 × 10^k that is >= raw. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) if (m * base >= raw - 1e-12 * base) return m * base;
  return 10 * base;
}

/** Decimals needed to tell prices apart at this tick step (2.5 → 1, 0.0005 → 4). */
export function decimalsForStep(step: number): number {
  if (!(step > 0)) return 2;
  let d = 0;
  while (d < 10 && Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) > 1e-9 * 10 ** d) d++;
  return d;
}

/** Decimals a series' prices actually use (looks at a sample), at least `min`. 1.07915 → 5, 100250.5 → 1. */
export function decimalsOfData(values: readonly number[], min = 0, max = 8): number {
  // Computed floats (a synthetic walk, a converted rate) carry noise digits: never show more than about six
  // significant digits' worth (100 → 4 decimals, 48,000 → 2, 1.08 → 6), whatever the raw numbers hold.
  let top = 0;
  for (const v of values) if (Number.isFinite(v) && Math.abs(v) > top) top = Math.abs(v);
  if (top > 0) max = Math.min(max, Math.max(2, min, 6 - Math.floor(Math.log10(top))));
  let d = min;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    let k = 0;
    while (k < max && Math.abs(Math.round(v * 10 ** k) - v * 10 ** k) > 1e-7) k++;
    if (k > d) d = k;
    if (d >= max) break;
  }
  return d;
}
