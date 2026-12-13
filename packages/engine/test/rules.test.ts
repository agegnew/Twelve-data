import { describe, expect, it } from 'vitest';
import type { Bar, Query } from '@trace/contracts';
import { evaluateQuery, evaluateSmaCross } from '../src/index.ts';
import { FORMING, operandMap, series, STRICT, withQuality } from './helpers.ts';

function run(bars: Bar[], query: Query, from = bars.length - 1, to = bars.length - 1) {
  return evaluateQuery({ bars, query, scope: { fromIndex: from, toIndex: to }, policy: STRICT, unit: 'USD' });
}
const ret = (intervals: number, direction: 'up' | 'down', thresholdPct: string): Query => ({ kind: 'return', intervals, direction, thresholdPct });

describe('return rule: R = 100·(C[t]/C[t−k] − 1) over k intervals (DOMAIN_MODEL §4)', () => {
  const closes = ['100', '103', '98', '102', '104', '110'];

  it('k intervals use k+1 closes: closes 100,103,98,102,104,110, k=5 → R = 10% (TC-001)', () => {
    // baseline is C[t−5] = 100 (a k-close window would wrongly use 103 and give 6.80%)
    // R = 100·(110 − 100)/100 = 10 > 9.99 → match
    const r = run(series(closes), ret(5, 'up', '9.99'));
    const e = r.endpoints[0]!;
    expect(e.status).toBe('match');
    expect(e.formulaId).toBe('return_up_v1');
    expect(e.inputBarIds).toEqual(['b001', 'b002', 'b003', 'b004', 'b005', 'b006']);
    expect(operandMap(e.operands)).toEqual({ baselineClose: '100', currentClose: '110', returnPct: '10', thresholdPct: '9.99' });
    expect(e.result).toEqual({ value: '10', unit: '%' });
    expect(r.status).toBe('complete');
  });

  it('earlier endpoints lack the k+1th close: insufficient_data, so the collection is partial', () => {
    const r = run(series(closes), ret(5, 'up', '9.99'), 0, 5);
    expect(r.endpoints.slice(0, 5).every((e) => e.status === 'insufficient_data' && e.reasons.includes('INSUFFICIENT_WARMUP'))).toBe(true);
    expect(r.summary).toEqual({ endpoints: 6, evaluated: 1, matches: 1, noMatch: 0, insufficient: 5, unavailable: 0 });
    expect(r.status).toBe('partial');
  });

  it('strict inequality: R exactly equal to the threshold is no_match (TC-003)', () => {
    // R = 10, threshold 10: 100·(110−100) = 1000 vs 10·100 = 1000 → not greater
    expect(run(series(closes), ret(5, 'up', '10')).endpoints[0]!.status).toBe('no_match');
  });

  it('down sign: closes 100,97 with magnitude 3 → R = −3, and −3 < −3 is false', () => {
    // R = 100·(97−100)/100 = −3
    const eq = run(series(['100', '97']), ret(1, 'down', '3')).endpoints[0]!;
    expect(eq.status).toBe('no_match');
    expect(eq.formulaId).toBe('return_down_v1');
    expect(eq.result).toEqual({ value: '-3', unit: '%' });
    // magnitude 2.99: −3 < −2.99 → match; an up rule never matches a fall
    expect(run(series(['100', '97']), ret(1, 'down', '2.99')).endpoints[0]!.status).toBe('match');
    expect(run(series(['100', '97']), ret(1, 'up', '0')).endpoints[0]!.status).toBe('no_match');
  });

  it('zero or negative baseline is unavailable with NONPOSITIVE_BASELINE, never a match (TC-004)', () => {
    for (const base of ['0', '-2']) {
      const r = run(series([base, '5']), ret(1, 'up', '0'));
      expect(r.endpoints[0]!.status, base).toBe('unavailable');
      expect(r.endpoints[0]!.reasons).toEqual(['NONPOSITIVE_BASELINE']);
      expect(r.endpoints[0]!.operands).toEqual([]);
      expect(r.status).toBe('unavailable');
      expect(r.summary.matches).toBe(0);
    }
  });

  it('a provisional bar inside the window is insufficient_data, not no_match', () => {
    const bars = withQuality(series(closes), 2, FORMING);
    const e = run(bars, ret(5, 'up', '0')).endpoints[0]!;
    expect(e.status).toBe('insufficient_data');
    expect(e.reasons).toEqual(['INPUT_NOT_RECONCILED']);
  });

  it('returnPct keeps 40 significant digits for small moves', () => {
    // B = 3, C = 3.0000001: R = 100·0.0000001/3 = 0.00001/3 = 0.000003333… → forty 3s
    const e = run(series(['3', '3.0000001']), ret(1, 'up', '0')).endpoints[0]!;
    expect(e.result!.value).toBe('0.00000' + '3'.repeat(40));
    expect(e.status).toBe('match');
  });

  it('invariant: raising a strict threshold never adds matches (TEST_PLAN §6)', () => {
    const bars = series(['100', '101', '99.5', '103', '103', '98', '104.5', '110', '107', '107.1', '95', '96']);
    const thresholds = ['0', '0.1', '0.5', '1', '2', '3', '5', '10', '20'];
    for (const k of [1, 2, 3]) {
      for (const direction of ['up', 'down'] as const) {
        const sets = thresholds.map((th) => new Set(run(bars, ret(k, direction, th), 0, bars.length - 1).endpoints.filter((e) => e.status === 'match').map((e) => e.endpointBarId)));
        for (let i = 1; i < sets.length; i++) {
          for (const id of sets[i]!) expect(sets[i - 1]!.has(id), `k=${k} ${direction} ${thresholds[i]}`).toBe(true);
        }
        // not vacuous: the loosest threshold matches something and the strictest matches less
        expect(sets[0]!.size).toBeGreaterThan(sets[sets.length - 1]!.size);
      }
    }
  });
});

describe('prior-high break: C[t] > max(H[t−N..t−1]), current high excluded (TC-005)', () => {
  // TEST_PLAN §2: previous highs 102, 103, 101; current close 104, current high 110 → reference max 103 → match
  const bars = series([
    { close: '100', high: '200' }, // outside a 3-bar lookback at the last endpoint
    { close: '100', high: '102' },
    { close: '100', high: '103' },
    { close: '100', high: '101' },
    { close: '104', high: '110' },
  ]);

  it('reference max excludes the current bar (110) and anything older than N bars (200)', () => {
    const e = run(bars, { kind: 'prior_high_break', lookback: 3 }).endpoints[0]!;
    expect(e.status).toBe('match');
    expect(e.formulaId).toBe('prior_high_break_v1');
    expect(operandMap(e.operands)).toEqual({ priorHigh: '103', currentClose: '104' });
    // N+1 bars, including the bar that holds the prior high
    expect(e.inputBarIds).toEqual(['b002', 'b003', 'b004', 'b005']);
    expect(e.result ?? null).toBeNull();
  });

  it('a lookback that reaches the 200 high is no_match', () => {
    // N=4: max(200, 102, 103, 101) = 200; 104 > 200 is false
    expect(run(bars, { kind: 'prior_high_break', lookback: 4 }).endpoints[0]!.status).toBe('no_match');
  });

  it('close equal to the prior high is not a break', () => {
    const eq = series([{ close: '1', high: '102' }, { close: '1', high: '103' }, { close: '1', high: '101' }, { close: '103', high: '110' }]);
    expect(run(eq, { kind: 'prior_high_break', lookback: 3 }).endpoints[0]!.status).toBe('no_match');
  });

  it('needs N preceding bars: an endpoint with fewer is insufficient_data', () => {
    const e = run(bars, { kind: 'prior_high_break', lookback: 3 }, 2, 2).endpoints[0]!;
    expect(e.status).toBe('insufficient_data');
    expect(e.reasons).toEqual(['INSUFFICIENT_WARMUP']);
  });

  it('an unparseable high in the reference window is unavailable', () => {
    const bad = bars.map((b, i) => (i === 3 ? { ...b, high: 'n/a' } : b));
    const e = run(bad, { kind: 'prior_high_break', lookback: 3 }).endpoints[0]!;
    expect(e.status).toBe('unavailable');
    expect(e.reasons).toEqual(['INVALID_PRICE']);
  });
});

describe('evaluateQuery dispatch', () => {
  it('sma_cross through evaluateQuery is exactly evaluateSmaCross', () => {
    const bars = series(['3', '2', '1', '4']);
    const input = { bars, scope: { fromIndex: 0, toIndex: 3 }, policy: STRICT, unit: 'USD' };
    const q = { kind: 'sma_cross', period: 3, direction: 'up' } as const;
    expect(evaluateQuery({ ...input, query: q })).toEqual(evaluateSmaCross({ ...input, query: q }));
  });
});
