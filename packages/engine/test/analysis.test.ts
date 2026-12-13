import { describe, expect, it } from 'vitest';
import { findEchoes, levelStats, summarizeRange } from '../src/index.ts';
import { series } from './helpers.ts';

// Four candles, worked by hand:
//   b001 O100 H105 L99  C104
//   b002 O104 H110 L103 C108
//   b003 O108 H109 L95  C96
//   b004 O96  H100 L94  C99   (latest)
const four = series([
  { open: '100', high: '105', low: '99', close: '104' },
  { open: '104', high: '110', low: '103', close: '108' },
  { open: '108', high: '109', low: '95', close: '96' },
  { open: '96', high: '100', low: '94', close: '99' },
]);

describe('summarizeRange', () => {
  it('reads a span: open to close, extremes, and where the latest close sits', () => {
    // b001..b003: open 100, close 96 → (96 − 100) / 100 × 100 = −4 %. High 110 (b002), low 95 (b003).
    // Latest close 99 is inside 95..110; since the span: (99 − 96) / 96 × 100 = 3.125 %.
    expect(summarizeRange(four, 0, 2)).toEqual({
      count: 3,
      fromBarId: 'b001',
      toBarId: 'b003',
      open: '100',
      close: '96',
      changePct: '-4',
      direction: 'down',
      high: '110',
      highBarId: 'b002',
      low: '95',
      lowBarId: 'b003',
      latestVsSpan: 'inside',
      sincePct: '3.125',
      latestClose: '99',
    });
  });

  it('accepts the ends in either order and clamps them to the loaded candles', () => {
    expect(summarizeRange(four, 2, 0)).toEqual(summarizeRange(four, 0, 2));
    expect(summarizeRange(four, -5, 99)?.count).toBe(4);
  });

  it('a span that ends at the latest candle has no "since" change', () => {
    // b004 alone: 96 → 99 = +3.125 %, up.
    const s = summarizeRange(four, 3, 3)!;
    expect(s.changePct).toBe('3.125');
    expect(s.direction).toBe('up');
    expect(s.sincePct).toBeNull();
  });
});

describe('levelStats', () => {
  it('counts candles whose range holds the level, and where price is now', () => {
    // Level 100: b001 (99..105) yes, b002 (103..110) no, b003 (95..109) yes, b004 (94..100) yes → 3, last b004.
    // Latest close 99 is below 100 by (99 − 100) / 100 × 100 = −1 %.
    expect(levelStats(four, '100', 0, 3)).toEqual({ price: '100', touches: 3, lastTouchBarId: 'b004', latestSide: 'below', distancePct: '-1' });
  });

  it('a malformed level is not guessed', () => {
    expect(levelStats(four, 'abc', 0, 3)).toBeNull();
  });
});

describe('findEchoes', () => {
  // Closes repeat every 12 candles, so the latest 10 returns have exact twins ending at indexes 11, 23 and 35.
  const cycle = ['100', '101', '103', '102', '105', '107', '104', '103', '106', '108', '107', '104'];
  const periodic = series(Array.from({ length: 60 }, (_, i) => cycle[i % 12]!));

  it('finds the exact repeats, newest first, and what followed each', () => {
    const r = findEchoes(periodic, { window: 10, horizon: 5 });
    expect(r.status).toBe('complete');
    // Latest window: closes b050..b060 (returns at indexes 50..59).
    expect(r.queryFromBarId).toBe('b050');
    expect(r.queryToBarId).toBe('b060');
    // Candidates end at e = 10..44 (e + 5 ≤ 59 − 10): 35 windows.
    expect(r.scanned).toBe(35);
    expect(r.echoes.map((e) => e.toBarId)).toEqual(['b036', 'b024', 'b012']);
    for (const e of r.echoes) {
      expect(e.similarity).toBe(1);
      // Each twin ends on close 104 (cycle[11]); five candles later is cycle[4] = 105: (105 − 104) / 104 × 100.
      expect(e.returnPct).toBe('0.9615384615384615384615384615384615384615');
      // Closes after it: 104, 100, 101, 103, 102, 105 → ratios to 104.
      expect(e.path[0]).toBe('1');
      expect(e.path[1]).toBe('0.9615384615384615384615384615384615384615');
      expect(e.path[5]).toBe('1.009615384615384615384615384615384615385');
      expect(e.maxRatio).toBe('1.009615384615384615384615384615384615385');
      expect(e.minRatio).toBe('0.9615384615384615384615384615384615384615');
    }
    expect(r.up).toBe(3);
    expect(r.down).toBe(0);
  });

  it('never returns overlapping echoes', () => {
    const r = findEchoes(periodic, { window: 10, horizon: 5, count: 3 });
    const ends = r.echoes.map((e) => Number(e.toBarId.slice(1)));
    for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) expect(Math.abs(ends[i]! - ends[j]!)).toBeGreaterThanOrEqual(5);
  });

  it('too little history or a flat latest window is insufficient data, not a guess', () => {
    expect(findEchoes(periodic.slice(0, 26), { window: 10, horizon: 5 }).status).toBe('insufficient_data');
    const flat = series(Array.from({ length: 60 }, () => '100'));
    const r = findEchoes(flat, { window: 10, horizon: 5 });
    expect(r.status).toBe('insufficient_data');
    expect(r.echoes).toEqual([]);
  });
});
