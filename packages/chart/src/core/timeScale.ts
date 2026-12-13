// Horizontal mapping. The time axis is measured in "slots" (one candle width each). Two pieces of state define the
// view: `spacing` (pixels per slot) and `rightSlot` (the slot at the plot's right edge, fractional). Everything else
// derives from those two numbers:
//
//   x(slot) = width − (rightSlot − slot) · spacing
//   slot(x) = rightSlot − (width − x) / spacing
//
// Pan moves rightSlot, zoom changes spacing while keeping the slot under the anchor fixed. When the view "follows"
// the live edge, new candles advance rightSlot by exactly what they add, so the picture never jumps; when the user
// has scrolled away, appends don't move the view at all.

export interface SlotBounds {
  first: number;
  last: number;
}

export class TimeScale {
  width = 0;
  spacing = 8;
  rightSlot = 0;
  /** Empty slots kept right of the newest candle while following. */
  rightMargin = 4;
  minSpacing = 0.5;
  maxSpacing = 64;
  follow = true;

  xOf(slot: number): number {
    return this.width - (this.rightSlot - slot) * this.spacing;
  }

  slotAt(x: number): number {
    return this.rightSlot - (this.width - x) / this.spacing;
  }

  /** Visible slot range [left, right]. */
  visible(): { from: number; to: number } {
    return { from: this.slotAt(0), to: this.rightSlot };
  }

  visibleCount(): number {
    return this.width / this.spacing;
  }

  panBy(dx: number, b: SlotBounds): void {
    if (!dx || !this.width) return;
    this.rightSlot -= dx / this.spacing;
    this.follow = false;
    this.clamp(b);
    // Dragging back to the live edge resumes following, so the newest candle stays in view again.
    if (this.rightSlot >= b.last + this.rightMargin - 0.5) {
      this.rightSlot = b.last + this.rightMargin;
      this.follow = true;
    }
  }

  /** Zooms by `factor` (>1 = in) keeping the slot under `anchorX` where it is. While following, the anchor is the
   *  newest candle, so the live edge stays put. */
  zoomAt(factor: number, anchorX: number, b: SlotBounds): void {
    if (!this.width || !Number.isFinite(factor) || factor <= 0) return;
    const x = this.follow ? this.xOf(b.last) : anchorX;
    const slot = this.slotAt(x);
    const next = Math.min(this.maxSpacing, Math.max(this.minSpacing, this.spacing * factor));
    if (next === this.spacing) return;
    this.spacing = next;
    this.rightSlot = slot + (this.width - x) / this.spacing;
    this.clamp(b);
  }

  /** Shows all slots from first to last. */
  fit(b: SlotBounds): void {
    if (!this.width) return;
    const n = Math.max(1, b.last - b.first + 1 + this.rightMargin);
    this.spacing = Math.min(this.maxSpacing, Math.max(this.minSpacing, this.width / n));
    this.rightSlot = b.last + this.rightMargin;
    this.follow = true;
  }

  /** Puts slot rom at the left edge and slot 	o at the right edge (to may be past the newest candle). Exact, so
   *  reading visible() and setting it back changes nothing. */
  setRange(from: number, to: number, b: SlotBounds): void {
    if (!this.width || !(to > from)) return;
    this.spacing = Math.min(this.maxSpacing, Math.max(this.minSpacing, this.width / (to - from)));
    this.rightSlot = to;
    this.follow = this.rightSlot >= b.last + this.rightMargin - 0.5;
    this.clamp(b);
  }

  scrollToLatest(b: SlotBounds): void {
    this.rightSlot = b.last + this.rightMargin;
    this.follow = true;
  }

  /** Called after data changed. Following: keep the newest candle at the same place. Otherwise: stay. */
  onData(b: SlotBounds): void {
    if (this.follow) this.rightSlot = b.last + this.rightMargin;
    this.clamp(b);
  }

  /** Keeps at least a few candles on screen, and no more than most of a screen of empty future. */
  clamp(b: SlotBounds): void {
    const visible = this.visibleCount();
    const maxRight = b.last + Math.max(this.rightMargin, visible * 0.75);
    const minRight = b.first + Math.min(2, Math.max(0, b.last - b.first));
    if (this.rightSlot > maxRight) this.rightSlot = maxRight;
    if (this.rightSlot < minRight) this.rightSlot = minRight;
  }
}
