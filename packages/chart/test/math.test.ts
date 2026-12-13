// Scale math and analytics, checked against values worked out by hand.
import { describe, expect, it } from 'vitest';
import { bollinger, ema, findEchoes, rangeStats, rsi, sma } from '../src/core/analytics.ts';
import { formatCompact, formatDuration, formatPct, formatPrice } from '../src/core/format.ts';
import { decimalsOfData, niceStep, PriceScale } from '../src/core/priceScale.ts';
import { TimeScale } from '../src/core/timeScale.ts';
import { timeTicks } from '../src/core/timeTicks.ts';

describe('TimeScale', () => {
  const setup = () => {
    const t = new TimeScale();
    t.width = 800;
    t.spacing = 10;
    t.rightMargin = 4;
    t.scrollToLatest({ first: 0, last: 99 });
    return t;
  };

  it('keeps the newest candle in place while following', () => {
    const t = setup();
    expect(t.xOf(99)).toBe(760);
    t.onData({ first: 0, last: 100 });
    expect(t.xOf(100)).toBe(760);
  });

  it('stops following on pan; appends then do not move the view', () => {
    const t = setup();
    t.panBy(100, { first: 0, last: 99 });
    expect(t.follow).toBe(false);
    expect(t.rightSlot).toBe(93);
    t.onData({ first: 0, last: 100 });
    expect(t.rightSlot).toBe(93);
    t.panBy(-200, { first: 0, last: 100 }); // dragging back to the edge resumes following
    expect(t.follow).toBe(true);
    expect(t.rightSlot).toBe(104);
  });

  it('zooms around the anchor', () => {
    const t = setup();
    t.panBy(200, { first: 0, last: 99 });
    const slot = t.slotAt(400);
    t.zoomAt(2, 400, { first: 0, last: 99 });
    expect(t.spacing).toBe(20);
    expect(t.slotAt(400)).toBeCloseTo(slot, 9);
  });

  it('fits and clamps', () => {
    const t = setup();
    t.fit({ first: 0, last: 99 });
    expect(t.spacing).toBeCloseTo(800 / 104, 9);
    t.rightSlot = -500;
    t.clamp({ first: 0, last: 99 });
    expect(t.rightSlot).toBe(2);
  });
});

describe('PriceScale', () => {
  it('picks nice steps', () => {
    expect(niceStep(0.3)).toBeCloseTo(0.5);
    expect(niceStep(2.2)).toBe(2.5);
    expect(niceStep(7)).toBe(10);
    expect(niceStep(1)).toBe(1);
  });

  it('fits with margins and maps both ways', () => {
    const s = new PriceScale();
    s.top = 0;
    s.height = 100;
    s.fit(90, 110);
    expect(s.yOf(110)).toBeCloseTo(10, 9);
    expect(s.yOf(90)).toBeCloseTo(92, 9);
    expect(s.priceAt(s.yOf(97.3))).toBeCloseTo(97.3, 9);
  });

  it('ticks at round values', () => {
    const s = new PriceScale();
    s.height = 440;
    s.fixed = { min: 0, max: 100 };
    s.fit(0, 0);
    expect(s.ticks()).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  });

  it('a manual stretch survives auto-fit until reset', () => {
    const s = new PriceScale();
    s.height = 100;
    s.fit(0, 100);
    s.stretch(2);
    const span = s.max - s.min;
    s.fit(0, 1000);
    expect(s.max - s.min).toBe(span);
    s.reset();
    s.fit(0, 1000);
    expect(s.max - s.min).toBeGreaterThan(1000);
  });

  it('reads decimals from the data', () => {
    expect(decimalsOfData([1.07915, 1.0792])).toBe(5);
    expect(decimalsOfData([100250.5, 100251])).toBe(1);
  });

  it('ignores float noise digits: about six significant digits at most', () => {
    expect(decimalsOfData([100.53307629, 101.13054769])).toBe(4); // 6 − 2
    expect(decimalsOfData([48239.0312345])).toBe(2); // 6 − 4, never below 2
    expect(decimalsOfData([1.0791512345])).toBe(6); // 6 − 0
    expect(decimalsOfData([0.000123456789])).toBe(8); // capped by max
  });
});

describe('formatting', () => {
  it('formats prices, sizes, percents and durations', () => {
    expect(formatPrice(100250.5, 2)).toBe('100,250.50');
    expect(formatPrice(-0.5, 2)).toBe('−0.50');
    expect(formatCompact(5_600_000)).toBe('5.60M');
    expect(formatPct(1.234)).toBe('+1.23%');
    expect(formatDuration(95_000)).toBe('1m 35s');
    expect(formatDuration(7_200_000)).toBe('2h');
  });

  it('labels midnight as a day boundary', () => {
    const t0 = Date.UTC(2026, 11, 12, 20);
    const ticks = timeTicks(t0, t0 + 8 * 3_600_000, 800, 'utc');
    const midnight = ticks.find((t) => t.time === Date.UTC(2026, 11, 13));
    expect(midnight).toMatchObject({ label: '13 Dec', major: true });
  });
});

describe('indicators (hand-calculated)', () => {
  it('SMA and EMA', () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    // k = 2/(3+1) = 0.5, seed = (2+4+6)/3 = 4; then 8·.5+4·.5 = 6; 12·.5+6·.5 = 9
    expect(ema([2, 4, 6, 8, 12], 3)).toEqual([null, null, 4, 6, 9]);
  });

  it('Wilder RSI', () => {
    // diffs +1 −1 +1 +1; seed gain .5 loss .5 → 50; then (.5+1)/2=.75 vs .25 → 75; .875 vs .125 → 87.5
    expect(rsi([1, 2, 1, 2, 3], 2)).toEqual([null, null, 50, 75, 87.5]);
    expect(rsi([5, 5, 5, 5], 2)[3]).toBe(50);
    expect(rsi([1, 2, 3, 4], 2)[3]).toBe(100);
  });

  it('Bollinger bands use the population SD', () => {
    const b = bollinger([1, 2, 3], 3, 2);
    expect(b.mid[2]).toBe(2);
    expect(b.upper[2]).toBeCloseTo(2 + 2 * Math.sqrt(2 / 3), 12);
    expect(b.lower[2]).toBeCloseTo(2 - 2 * Math.sqrt(2 / 3), 12);
  });
});

describe('range stats (hand-calculated)', () => {
  const bars = [
    { time: 0, open: 10, high: 12, low: 9, close: 11, volume: 100 },
    { time: 60_000, open: 11, high: 15, low: 10, close: 14, volume: 200 },
    { time: 120_000, open: 14, high: 14, low: 8, close: 9, volume: 50 },
  ];
  it('summarises a range', () => {
    const s = rangeStats(bars, 0, 2)!;
    expect(s).toMatchObject({ bars: 3, open: 10, close: 9, change: -1, high: 15, highTime: 60_000, low: 8, lowTime: 120_000, volume: 350, upBars: 2, downBars: 1, missingIntervals: 0 });
    expect(s.changePct).toBeCloseTo(-10, 12);
    // Peak before the last candle is 15 → its low 8: (8−15)/15
    expect(s.maxDrawdownPct).toBeCloseTo(-46.6667, 3);
    // Trough before the second candle is 9 → its high 15: (15−9)/9
    expect(s.maxRunupPct).toBeCloseTo(66.6667, 3);
    // Returns 14/11−1 and 9/14−1, sample SD
    expect(s.volatilityPct).toBeCloseTo(44.54, 1);
  });
  it('counts missing data inside the range and accepts reversed ends', () => {
    expect(rangeStats(bars, 2, 0, (i) => (i === 2 ? 3 : 0))!.missingIntervals).toBe(3);
    expect(rangeStats([], 0, 1)).toBeNull();
  });
});

describe('echoes', () => {
  // A series that repeats every 40 candles: the latest window's shape recurs exactly at ends ≡ 239 (mod 40).
  const closes = Array.from({ length: 240 }, (_, i) => 100 + 5 * Math.sin((2 * Math.PI * i) / 40) + 2 * Math.sin((2 * Math.PI * i) / 10));

  it('finds the exact repeats, without overlap, each with a full horizon after it', () => {
    const e = findEchoes(closes, { window: 20, horizon: 10, count: 5 })!;
    expect(e.matches.map((m) => m.end).sort((a, b) => a - b)).toEqual([39, 79, 119, 159, 199]);
    for (const m of e.matches) {
      expect(m.score).toBeCloseTo(1, 9);
      expect(m.end + e.horizon).toBeLessThanOrEqual(239 - 20);
    }
    // Every match continued the same way, so the median path is that continuation.
    const expected = closes[40]! / closes[39]! - 1;
    expect(e.median[0]).toBeCloseTo(expected, 12);
    expect(e.low[0]).toBeCloseTo(expected, 12);
    expect(e.high[0]).toBeCloseTo(expected, 12);
  });

  it('needs enough history and a non-flat window', () => {
    expect(findEchoes(closes.slice(0, 40), { window: 20, horizon: 10 })).toBeNull();
    expect(findEchoes(new Array(200).fill(5), { window: 20, horizon: 10 })).toBeNull();
  });
});
