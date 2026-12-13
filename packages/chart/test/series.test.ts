// The update rules of the candle store, with hand-built inputs (see the table at the top of series.ts).
import { describe, expect, it } from 'vitest';
import { aggregate, bucketStart, parseInterval, WEEK } from '../src/core/interval.ts';
import { BarSeries } from '../src/core/series.ts';
import type { Bar } from '../src/core/types.ts';

const M = 60_000;
const bar = (i: number, c = 10 + i, extra: Partial<Bar> = {}): Bar => ({ time: i * M, open: c, high: c + 1, low: c - 1, close: c, ...extra });

describe('intervals', () => {
  it('parses and buckets', () => {
    expect(parseInterval('1m')).toBe(M);
    expect(parseInterval('5min')).toBe(5 * M);
    expect(parseInterval('4h')).toBe(4 * 3_600_000);
    expect(parseInterval('1D')).toBe(86_400_000);
    expect(() => parseInterval('soon')).toThrow();
    expect(bucketStart(7 * M + 5_000, 5 * M)).toBe(5 * M);
    // Hourly stock bars open at :30 → phase keeps them there.
    expect(bucketStart(10 * 3_600_000 + 45 * M, 3_600_000, 30 * M)).toBe(10 * 3_600_000 + 30 * M);
    // 1970-01-08 is a Thursday; its week starts Monday 1970-01-05.
    expect(bucketStart(7 * 86_400_000 + 1, WEEK)).toBe(4 * 86_400_000);
  });

  it('aggregates OHLCV into coarser candles', () => {
    const bars: Bar[] = [
      { time: 0, open: 10, high: 12, low: 9, close: 11, volume: 5 },
      { time: M, open: 11, high: 15, low: 10, close: 14, volume: 7 },
      { time: 5 * M, open: 14, high: 14, low: 8, close: 9 },
    ];
    expect(aggregate(bars, 5 * M)).toEqual([
      { time: 0, open: 10, high: 15, low: 9, close: 14, volume: 12 },
      { time: 5 * M, open: 14, high: 14, low: 8, close: 9 },
    ]);
  });
});

describe('BarSeries', () => {
  it('cleans history: sorts, keeps the later duplicate, rejects malformed bars', () => {
    const s = new BarSeries({ intervalMs: M });
    const r = s.setHistory([bar(2), bar(0), bar(1), bar(1, 50), { time: 3 * M, open: 1, high: 0, low: 2, close: 1 }]);
    expect(r).toEqual({ accepted: 3, duplicates: 1, rejected: 1 });
    expect(s.bars.map((b) => b.time)).toEqual([0, M, 2 * M]);
    expect(s.bars[1]!.close).toBe(50);
  });

  it('classifies every live update exactly once', () => {
    const s = new BarSeries({ intervalMs: M });
    s.setHistory([bar(0), bar(1), bar(3)]); // minute 2 is missing
    expect(s.quality).toMatchObject({ gaps: 1, missingIntervals: 1 });
    expect(s.upsert(bar(4)).kind).toBe('append');
    expect(s.upsert(bar(4)).kind).toBe('duplicate');
    expect(s.upsert(bar(4, 99)).kind).toBe('update');
    expect(s.upsert(bar(2)).kind).toBe('insert'); // late arrival fills the hole
    expect(s.quality).toMatchObject({ gaps: 0, missingIntervals: 0, outOfOrder: 1, duplicates: 1 });
    expect(s.upsert(bar(1, 77)).kind).toBe('update'); // correction of a closed candle
    expect(s.quality.corrections).toBe(1);
    expect(s.upsert({ time: Number.NaN, open: 1, high: 1, low: 1, close: 1 }).kind).toBe('rejected');
    expect(s.quality.rejected).toBe(1);
    expect(s.bars.map((b) => b.time / M)).toEqual([0, 1, 2, 3, 4]);
  });

  it('copies bars on the way in', () => {
    const s = new BarSeries({ intervalMs: M });
    const b = bar(0);
    s.upsert(b);
    b.close = 999;
    expect(s.bars[0]!.close).toBe(10);
  });

  it('aggregates ticks; a late tick widens the range but never moves the close', () => {
    const s = new BarSeries({ intervalMs: M });
    expect(s.applyTick({ time: 0, price: 10 }).kind).toBe('append');
    s.applyTick({ time: 30_000, price: 12 });
    expect(s.applyTick({ time: 30_000, price: 12 }).kind).toBe('duplicate');
    s.applyTick({ time: 10_000, price: 5 }); // arrived late
    expect(s.bars[0]).toEqual({ time: 0, open: 10, high: 12, low: 5, close: 12 });
    s.applyTick({ time: 61_000, price: 13 });
    expect(s.bars.length).toBe(2);
    expect(s.bars[1]).toEqual({ time: M, open: 13, high: 13, low: 13, close: 13 });
    expect(s.applyTick({ time: 1, price: Number.POSITIVE_INFINITY }).kind).toBe('rejected');
  });

  it('keeps memory bounded', () => {
    const s = new BarSeries({ intervalMs: M, capacity: 10 });
    for (let i = 0; i < 15; i++) s.upsert(bar(i));
    expect(s.length).toBe(10);
    expect(s.first()!.time).toBe(5 * M);
  });

  it('tells market closures from missing data', () => {
    const s = new BarSeries({ intervalMs: M, continuous: false });
    s.setHistory([bar(0), bar(1), bar(3), { ...bar(0), time: 2 * 86_400_000 }]);
    expect(s.quality).toMatchObject({ gaps: 1, missingIntervals: 1 }); // the weekend is not a gap
    expect(s.isSessionBreak(3 * M, 2 * 86_400_000)).toBe(true);
    const c = new BarSeries({ intervalMs: M, continuous: true });
    c.setHistory([bar(0), { ...bar(0), time: 10 * M }]);
    expect(c.quality.missingIntervals).toBe(9);
  });

  it('merges a reconnect backfill', () => {
    const s = new BarSeries({ intervalMs: M });
    s.setHistory([bar(0), bar(1)]);
    const r = s.merge([bar(3), bar(1), bar(2), bar(4, 20)]);
    expect(r).toEqual({ append: 3, update: 0, insert: 0, duplicate: 1, rejected: 0 });
    expect(s.length).toBe(5);
    expect(s.quality.gaps).toBe(0);
  });
});
