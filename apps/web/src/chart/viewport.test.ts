import { describe, expect, it } from 'vitest';
import { anchorOf, viewRangeIn } from './viewport.ts';

const ids = (prefix: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => ({ id: `${prefix}${from + k}` }));
function source(list: Array<{ id: string }>) {
  const index = new Map(list.map((b, i) => [b.id, i]));
  return { bars: list, indexOf: (id: string) => index.get(id) };
}

describe('viewport anchor', { timeout: 30_000 }, () => {
  it('anchors on the middle bar and keeps the extent around it', () => {
    // 100 bars, view 40.2..60.8: middle 50.5 rounds to 51 → offsets 40.2-51 and 60.8-51.
    const a = anchorOf(ids('b', 0, 99), { from: 40.2, to: 60.8 });
    expect(a?.id).toBe('b51');
    expect(a?.from).toBeCloseTo(-10.8, 10);
    expect(a?.to).toBeCloseTo(9.8, 10);
  });

  it('is null when the view follows the latest bar (within two bars of the right edge)', () => {
    // 100 bars: the last index is 99, so the view follows when its right edge is at 98 or beyond (the atLatest rule).
    expect(anchorOf(ids('b', 0, 99), { from: 60, to: 98 })).toBeNull();
    expect(anchorOf(ids('b', 0, 99), { from: 60, to: 97.9 })).not.toBeNull();
    expect(anchorOf([], { from: 0, to: 1 })).toBeNull();
  });

  it('clamps the anchor bar into the loaded bars', () => {
    expect(anchorOf(ids('b', 0, 9), { from: -30, to: -10 })?.id).toBe('b0');
  });
});

describe('range in the new source', { timeout: 30_000 }, () => {
  it('keeps the same bars on screen when the new source indexes them differently', () => {
    // Pinned bars b0..b99; live adds 50 older bars in front: b51 moves from index 51 to 101.
    const anchor = anchorOf(ids('b', 0, 99), { from: 40, to: 62 })!; // middle 51
    expect(viewRangeIn(source(ids('b', -50, 120)), null, anchor)).toEqual({ from: 90, to: 112 });
  });

  it('prefers a stored range when both of its bars exist, with half a bar of margin', () => {
    const src = source(ids('b', 0, 99));
    expect(viewRangeIn(src, { fromBarId: 'b10', toBarId: 'b20' }, null)).toEqual({ from: 9.5, to: 20.5 });
  });

  it('falls back to the anchor, then to null (jump to latest), when bars are missing', () => {
    const src = source(ids('b', 0, 99));
    const anchor = { id: 'b30', from: -5, to: 5 };
    expect(viewRangeIn(src, { fromBarId: 'gone', toBarId: 'b20' }, anchor)).toEqual({ from: 25, to: 35 });
    expect(viewRangeIn(src, { fromBarId: 'b20', toBarId: 'b10' }, null)).toBeNull();
    expect(viewRangeIn(src, null, { id: 'gone', from: -5, to: 5 })).toBeNull();
    expect(viewRangeIn(src, null, null)).toBeNull();
  });
});
