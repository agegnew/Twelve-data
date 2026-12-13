// The chart model without a browser: slot mapping, stable views under history loads and live updates, timeframe
// switching, and the display list it produces.
import { describe, expect, it } from 'vitest';
import { ChartModel } from '../src/core/model.ts';
import type { Prim } from '../src/core/scene.ts';
import type { Bar } from '../src/core/types.ts';

const M = 60_000;
const T0 = Date.UTC(2026, 11, 13, 9, 0);
const mk = (i: number, c = 100 + Math.sin(i / 5) * 3): Bar => ({ time: T0 + i * M, open: c - 0.5, high: c + 1, low: c - 1.5, close: c, volume: 10 + i });
const range = (a: number, b: number) => Array.from({ length: b - a }, (_, k) => mk(a + k));
const model = (gaps: 'show' | 'collapse' = 'show') => {
  const m = new ChartModel({ gaps, timeZone: 'utc' }, (t) => t.length * 6);
  m.resize(800, 400);
  return m;
};
const kinds = (prims: Prim[]) => prims.map((p) => p.k);

describe('slots', () => {
  it('shows missing intervals as space in "show" mode and packs them in "collapse" mode', () => {
    const bars = [mk(0), mk(1), mk(2), mk(5)];
    const show = model('show');
    show.setData(bars, { interval: '1m' });
    expect(show.slotOfIndex(3)).toBe(5);
    expect(kinds(show.buildBase())).toContain('hatch');
    const packed = model('collapse');
    packed.setData(bars, { interval: '1m' });
    expect(packed.slotOfIndex(3)).toBe(3);
    expect(packed.slotOfTime(T0 + 5 * M)).toBe(3);
    expect(packed.timeOfSlot(3)).toBe(T0 + 5 * M);
  });
});

describe('a stable view', () => {
  for (const gaps of ['show', 'collapse'] as const) {
    it(`older history does not move what is on screen (${gaps})`, () => {
      const m = model(gaps);
      m.setData(range(100, 300), { interval: '1m' });
      m.panBy(300);
      const before = m.visibleRange()!;
      const x = m.xOfTime(T0 + 200 * M);
      expect(m.prependHistory(range(0, 100))).toBe(100);
      expect(m.visibleRange()).toEqual(before);
      expect(m.xOfTime(T0 + 200 * M)).toBeCloseTo(x, 9);
    });
  }

  it('a live candle keeps the newest candle at the same x while following', () => {
    const m = model();
    m.setData(range(0, 200), { interval: '1m' });
    const x = m.xOfTime(T0 + 199 * M);
    m.update(mk(200));
    expect(m.xOfTime(T0 + 200 * M)).toBeCloseTo(x, 9);
  });

  it('does not move when the person scrolled away', () => {
    const m = model();
    m.setData(range(0, 200), { interval: '1m' });
    m.panBy(400);
    const before = m.visibleRange();
    m.update(mk(200));
    m.pushTick({ time: T0 + 200 * M + 5_000, price: 120 });
    expect(m.visibleRange()).toEqual(before);
  });
});

describe('timeframes', () => {
  it('aggregates the raw data and keeps live ticks flowing into the coarse candle', () => {
    const m = model();
    m.setData(range(0, 100), { interval: '1m' });
    expect(m.setTimeframe('5m')).toBe(true);
    expect(m.view!.length).toBe(20);
    const first = m.view!.bars[0]!;
    const raw = range(0, 5);
    expect(first).toMatchObject({ time: T0, open: raw[0]!.open, close: raw[4]!.close, high: Math.max(...raw.map((b) => b.high)), low: Math.min(...raw.map((b) => b.low)) });
    m.pushTick({ time: T0 + 99 * M + 30_000, price: 150 });
    expect(m.view!.last()!.close).toBe(150);
    expect(m.view!.last()!.high).toBe(150);
    expect(m.setTimeframe('90s')).toBe(false); // not a multiple of the raw candle: refuse rather than invent
    expect(m.setTimeframe('1m')).toBe(true);
    expect(m.view!.length).toBe(100);
  });

  it('keeps the same moment on screen when switching while scrolled away', () => {
    const m = model();
    m.setData(range(0, 600), { interval: '1m' });
    m.panBy(1500);
    const edge = m.rightEdgeTime()!;
    m.setTimeframe('5m');
    expect(Math.abs(m.rightEdgeTime()! - edge)).toBeLessThanOrEqual(5 * M);
  });
});

describe('display list', () => {
  it('draws only the visible candles, in one batched primitive', () => {
    const m = model();
    m.setData(range(0, 5000), { interval: '1m' });
    const prims = m.buildBase();
    const candles = prims.find((p) => p.k === 'candles');
    expect(candles && candles.k === 'candles' && candles.n).toBeGreaterThan(50);
    expect(candles && candles.k === 'candles' && candles.n).toBeLessThan(200);
  });

  it('shows the feed state honestly', () => {
    const m = model();
    m.setData(range(0, 50), { interval: '1m' });
    m.status = 'live';
    const now = Date.now();
    m.base!.quality.lastUpdateAt = now;
    const text = (prims: Prim[]) => prims.flatMap((p) => (p.k === 'text' ? [p.text] : [])).join(' | ');
    expect(text(m.buildOverlay(now))).toContain('LIVE');
    expect(text(m.buildOverlay(now + 60_000))).toContain('STALE');
    m.status = 'reconnecting';
    expect(text(m.buildOverlay(now))).toContain('RECONNECTING');
    m.update(mk(50));
    m.update(mk(50));
    expect(text(m.buildOverlay(now))).toContain('1 duplicate ignored');
  });

  it('claims no feed state until there is evidence for one', () => {
    const m = model();
    m.setData(range(0, 50), { interval: '1m' });
    const text = (prims: Prim[]) => prims.flatMap((p) => (p.k === 'text' ? [p.text] : [])).join(' | ');
    const now = Date.now();
    // History only, and the host never said anything about its feed: no LIVE, no OFFLINE.
    expect(text(m.buildOverlay(now))).not.toMatch(/LIVE|OFFLINE|STALE/);
    // Updates arriving are evidence of a live feed; their stopping is evidence of a stale one.
    m.base!.quality.lastUpdateAt = now;
    expect(text(m.buildOverlay(now))).toContain('LIVE');
    expect(text(m.buildOverlay(now + 60_000))).toContain('STALE');
  });

  it('measures a selected range', () => {
    const m = model();
    m.setData(range(0, 50), { interval: '1m' });
    m.setSelection(T0 + 10 * M, T0 + 19 * M);
    expect(m.selectionStats()!.bars).toBe(10);
    const text = m.buildOverlay().flatMap((p) => (p.k === 'text' ? [p.text] : []));
    expect(text).toContain('Max drawdown');
  });

  it('projects echoes past the last candle and labels them as history', () => {
    const m = model();
    const bars = Array.from({ length: 400 }, (_, i) => mk(i, 100 + 5 * Math.sin((2 * Math.PI * i) / 40)));
    m.setData(bars, { interval: '1m' });
    const e = m.showEchoes({ window: 20, horizon: 10 })!;
    expect(e.matches.length).toBeGreaterThan(0);
    const text = m.buildBase().flatMap((p) => (p.k === 'text' ? [p.text] : []));
    expect(text.some((t) => t.includes('history, not a forecast'))).toBe(true);
  });

  it('anchors shapes to time, so they survive a timeframe switch', () => {
    const m = model();
    m.setData(range(0, 300), { interval: '1m' });
    m.shapes = [{ kind: 'vline', id: 'v', time: T0 + 250 * M }];
    const x1 = m.xOfTime(T0 + 250 * M);
    m.setTimeframe('5m');
    const x2 = m.xOfTime(T0 + 250 * M);
    expect(x1).toBeGreaterThan(0);
    expect(x2).toBeGreaterThan(0);
    expect(x2).toBeLessThan(m.plotWidth());
  });
});
