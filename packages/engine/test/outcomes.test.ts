import { describe, expect, it } from 'vitest';
import { forwardOutcomes } from '../src/index.ts';
import { asStream, FORMING, intraday, LOOSE_GAPS, PROVISIONAL, PROVISIONAL_LOOSE_GAPS, series, SETTLED, STRICT, withGapBefore, withQuality } from './helpers.ts';

describe('forwardOutcomes: observed forward returns after endpoints, from frozen bars only', () => {
  // closes: b001 100, b002 110, b003 50, b004 60, b005 100, b006 90, b007 50, b008 80
  const bars = series(['100', '110', '50', '60', '100', '90', '50', '80']);
  const { perEndpoint, summary } = forwardOutcomes(bars, [0, 2, 4, 6], [1, 2], STRICT);

  it('per-endpoint returns, 100·(C[t+h] − C[t])/C[t]', () => {
    // h=1: 100→110 = +10, 50→60 = +20, 100→90 = −10, 50→80 = +60
    // h=2: 100→50 = −50, 50→100 = +100, 100→50 = −50, b007+2 = index 8 does not exist → insufficient
    expect(perEndpoint.map((row) => row.map((r) => r.returnPct))).toEqual([
      ['10', '-50'],
      ['20', '100'],
      ['-10', '-50'],
      ['60', null],
    ]);
    expect(perEndpoint[0]![0]).toEqual({ bars: 1, status: 'observed', toBarId: 'b002', returnPct: '10' });
    expect(perEndpoint[3]![1]).toEqual({ bars: 2, status: 'insufficient_data', toBarId: null, returnPct: null });
  });

  it('even-count median averages the two middle values; mean is separate', () => {
    // h=1 sorted: −10, 10, 20, 60 → median (10+20)/2 = 15; mean (10+20−10+60)/4 = 80/4 = 20
    expect(summary[0]).toEqual({ bars: 1, matches: 4, observed: 4, higher: 3, lower: 1, unchanged: 0, insufficient: 0, unavailable: 0, medianReturnPct: '15', meanReturnPct: '20' });
  });

  it('odd-count median and a missing horizon counted as insufficient, not as zero', () => {
    // h=2 sorted: −50, −50, 100 → median −50; mean 0/3 = 0
    expect(summary[1]).toEqual({ bars: 2, matches: 4, observed: 3, higher: 1, lower: 2, unchanged: 0, insufficient: 1, unavailable: 0, medianReturnPct: '-50', meanReturnPct: '0' });
  });

  it('an unchanged close is counted as unchanged', () => {
    const r = forwardOutcomes(series(['100', '100']), [0], [1], STRICT);
    expect(r.perEndpoint[0]![0]!.returnPct).toBe('0');
    expect(r.summary[0]).toMatchObject({ observed: 1, higher: 0, lower: 0, unchanged: 1, medianReturnPct: '0' });
  });

  it('a zero or negative base close is unavailable, never Infinity or 0', () => {
    for (const base of ['0', '-1']) {
      const r = forwardOutcomes(series([base, '5']), [0], [1], STRICT);
      expect(r.perEndpoint[0]![0]).toEqual({ bars: 1, status: 'unavailable', toBarId: 'b002', returnPct: null });
      expect(r.summary[0]).toMatchObject({ observed: 0, unavailable: 1, medianReturnPct: null, meanReturnPct: null });
    }
  });

  it('a forward bar that is not settled makes the horizon insufficient', () => {
    const r = forwardOutcomes(withQuality(series(['100', '110', '120']), 1, FORMING), [0], [1, 2], STRICT);
    expect(r.perEndpoint[0]!.map((x) => x.status)).toEqual(['insufficient_data', 'insufficient_data']);
    // allow_provisional accepts it: 100→110 = +10, 100→120 = +20
    const loose = forwardOutcomes(withQuality(series(['100', '110', '120']), 1, FORMING), [0], [1, 2], { barPolicy: 'allow_provisional', gapPolicy: 'require_covered_window' });
    expect(loose.perEndpoint[0]!.map((x) => x.returnPct)).toEqual(['10', '20']);
  });

  it('a missing interval inside a stream-built forward window is insufficient under require_covered_window only', () => {
    // b002 is a Trace stream aggregate one minute late: with a stream bar in the pair it must be exactly contiguous.
    const gap = asStream(withGapBefore(series(['100', '110']), 1), [1]);
    expect(forwardOutcomes(gap, [0], [1], PROVISIONAL).perEndpoint[0]![0]!.status).toBe('insufficient_data');
    expect(forwardOutcomes(gap, [0], [1], PROVISIONAL_LOOSE_GAPS).perEndpoint[0]![0]!.returnPct).toBe('10');
  });

  it('a closure the provider skipped (provider bars) does not void the forward window', () => {
    // Friday 20:00 bar (ends 21:00), next provider bar Monday 14:00: 100 → 110 = +10 one bar later
    const bars = intraday([
      ['2026-11-06T20:00:00Z', '100'],
      ['2026-11-09T14:00:00Z', '110'],
    ]);
    expect(forwardOutcomes(bars, [0], [1], STRICT).perEndpoint[0]![0]).toEqual({ bars: 1, status: 'observed', toBarId: 'h002', returnPct: '10' });
  });

  it('an observation gap reported on a forward bar voids the window under require_covered_window', () => {
    const bars = withQuality(series(['100', '110']), 1, { ...SETTLED, observedCoverage: 'gap' });
    expect(forwardOutcomes(bars, [0], [1], STRICT).perEndpoint[0]![0]!.status).toBe('insufficient_data');
    expect(forwardOutcomes(bars, [0], [1], LOOSE_GAPS).perEndpoint[0]![0]!.returnPct).toBe('10');
  });

  it('keeps 40 significant digits', () => {
    // 100·(3.0000001 − 3)/3 = 0.00001/3 = 0.000003333… → forty 3s
    expect(forwardOutcomes(series(['3', '3.0000001']), [0], [1], STRICT).perEndpoint[0]![0]!.returnPct).toBe('0.00000' + '3'.repeat(40));
  });

  it('no endpoints: zero counts and null statistics', () => {
    const r = forwardOutcomes(bars, [], [5], STRICT);
    expect(r.perEndpoint).toEqual([]);
    expect(r.summary).toEqual([{ bars: 5, matches: 0, observed: 0, higher: 0, lower: 0, unchanged: 0, insufficient: 0, unavailable: 0, medianReturnPct: null, meanReturnPct: null }]);
  });
});
