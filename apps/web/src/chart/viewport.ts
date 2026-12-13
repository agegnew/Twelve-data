// Pure viewport arithmetic for source changes (pin, return to live, snapshot restore). Bars are matched by id, so a
// view survives a swap between sources whose indexes differ. No chart library here: unit tests import it directly.

/** A bar near the middle of the view and the view's logical extent around that bar. */
export interface ViewAnchor {
  id: string;
  from: number;
  to: number;
}

export interface IdRange {
  fromBarId: string;
  toBarId: string;
}

interface IndexedBars {
  bars: ReadonlyArray<{ id: string }>;
  indexOf(id: string): number | undefined;
}

/**
 * The anchor of a visible logical range, or null when the view is following the latest bar (the same "within two
 * bars of the right edge" rule as the chart's atLatest), so a followed view keeps following.
 */
export function anchorOf(bars: ReadonlyArray<{ id: string }>, r: { from: number; to: number }): ViewAnchor | null {
  if (!bars.length || r.to >= bars.length - 2) return null;
  const i = Math.min(bars.length - 1, Math.max(0, Math.round((r.from + r.to) / 2)));
  return { id: bars[i]!.id, from: r.from - i, to: r.to - i };
}

/**
 * The logical range to show in a new source: the stored range when both its bars are there, else the anchor's
 * extent around the anchor bar, else null (the caller jumps to the latest bar).
 */
export function viewRangeIn(source: IndexedBars, range: IdRange | null, anchor: ViewAnchor | null): { from: number; to: number } | null {
  if (range) {
    const a = source.indexOf(range.fromBarId);
    const b = source.indexOf(range.toBarId);
    // Half a bar of margin each side, so both end bars are drawn whole.
    if (a !== undefined && b !== undefined && a <= b) return { from: a - 0.5, to: b + 0.5 };
  }
  if (anchor) {
    const i = source.indexOf(anchor.id);
    if (i !== undefined) return { from: i + anchor.from, to: i + anchor.to };
  }
  return null;
}
