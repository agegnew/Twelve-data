import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Bar } from '@trace/contracts';
import { NEXT_CLOSE_FORMULA_ID, nextCloseBoundary, nextCloseScenario, queryHashInput } from '../src/index.ts';
import { decEq, FORMING, series, SETTLED, withGapBefore, withQuality } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const examples = resolve(here, '../../../trace-documentation/trace-documentation/examples');
const readExample = (name: string) => JSON.parse(readFileSync(resolve(examples, name), 'utf8'));
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

// Contract-pack fixture: closes 1–19 = 100.00, close 20 = 99.00, close 21 = 102.00 (ids b001..b021).
const DOCS_CLOSES = [...Array(19).fill('100.00'), '99.00', '102.00'];
// TEST_PLAN §2 fixture: 120 followed by nineteen 100s.
const PLAN_CLOSES = ['120', ...Array(19).fill('100')];

function scenario(bars: Bar[], anchorIndex: number, period: number, assumedNextClose: string, gapPolicy: 'require_covered_window' | 'available_bars' = 'require_covered_window') {
  return nextCloseScenario({ bars, anchorIndex, period, assumedNextClose, gapPolicy });
}

describe('next-close scenario: contract-pack fixture (N=20, anchor = bar 21, p = 101)', () => {
  // S = closes 3..21 (the 19 closes ending at the anchor) = 17·100 + 99 + 102 = 1901
  // boundary = 1901/19 = 100 + 1/19; 1/19 = 0.(052631578947368421) repeating.
  //   40 significant digits = 3 integer digits + 37 decimals: 0526315789473684210526315789473684210|52…
  //   the next digits are 5,2,… (> half) so the last kept 0 rounds up → …4211
  // previous SMA (closes 2..21) = (18·100 + 99 + 102)/20 = 2001/20 = 100.05; anchor 102·20 = 2040 > 2001 → above
  // hypothetical SMA = (1901 + 101)/20 = 2002/20 = 100.1; p·(N−1) = 101·19 = 1919 > 1901 → above
  const bars = series(DOCS_CLOSES);
  const r = scenario(bars, 20, 20, '101.00');

  it('computes S, the exact boundary and the hypothetical SMA', () => {
    expect(r.status).toBe('complete');
    expect(decEq(r.scenario.precedingSum, '1901')).toBe(true);
    expect(r.scenario.boundary).toBe('100.0526315789473684210526315789473684211');
    expect(decEq(r.scenario.hypotheticalSma, '100.1')).toBe(true);
    expect(decEq(r.scenario.previousSma, '100.05')).toBe(true);
    expect(r.scenario.previousClose).toBe('102.00');
    expect(r.scenario.assumedNextClose).toBe('101.00');
  });

  it('next close above the SMA, but no NEW upward cross because the anchor is already above', () => {
    expect(r.scenario.positionVsSma).toBe('above');
    expect(r.scenario.nextAboveSma).toBe('match');
    expect(r.scenario.newUpwardCross).toBe('no_match');
    expect(r.scenario.reasons).toEqual([]);
  });

  it('input bars are the N closes ending at the anchor (b002..b021)', () => {
    expect(r.scenario.inputBarIds).toEqual(bars.slice(1, 21).map((b) => b.id));
    expect(r.scenario.inputBarIds[0]).toBe('b002');
    expect(r.scenario.anchorBarId).toBe('b021');
  });

  it('reproduces the contract example response from the contract example snapshot', () => {
    const snap = readExample('response-snapshot.json');
    const req = readExample('request-next-close.json');
    const expected = readExample('response-next-close.json').scenario;
    const anchorIndex = (snap.bars as Bar[]).findIndex((b) => b.id === req.anchorBarId);
    const got = nextCloseScenario({ bars: snap.bars, anchorIndex, period: req.period, assumedNextClose: req.assumedNextClose, gapPolicy: req.gapPolicy });
    for (const k of ['previousClose', 'previousSma', 'precedingSum', 'boundary', 'hypotheticalSma', 'assumedNextClose'] as const) {
      expect(decEq(got.scenario[k], expected[k]), k).toBe(true);
    }
    expect(got.scenario.positionVsSma).toBe(expected.positionVsSma);
    expect(got.scenario.nextAboveSma).toBe(expected.nextAboveSma);
    expect(got.scenario.newUpwardCross).toBe(expected.newUpwardCross);
    expect(got.scenario.inputBarIds).toEqual(expected.inputBarIds);
    expect(NEXT_CLOSE_FORMULA_ID).toBe(readExample('response-next-close.json').evidence[0].formulaId);
  });

  it('the contract example queryHash is SHA-256 of the normalized next_close operation', () => {
    const req = readExample('request-next-close.json');
    const res = readExample('response-next-close.json');
    const h = sha256(queryHashInput({ engineVersion: res.engineVersion, primarySnapshotId: res.snapshotId, inputSnapshotIds: [res.snapshotId], operation: req }));
    expect(h).toBe(res.queryHash);
    expect(h).toBe(readExample('arithmetic-expectations.json').hashes.nextClose);
  });

  it('display rounding never decides: p just below and just above the exact boundary 1901/19', () => {
    // truncated boundary t = 100.052631578947368421052631578947368421 (36 decimals):
    //   19·t = 1900 + 0.999999999999999999999999999999999999 < 1901 → below
    const below = scenario(bars, 20, 20, '100.052631578947368421052631578947368421');
    expect(below.scenario.positionVsSma).toBe('below');
    expect(below.scenario.nextAboveSma).toBe('no_match');
    // the 40-digit rounded boundary is t + 1e-37: 19·(t + 1e-37) = 1901.0000…0019 > 1901 → above
    const above = scenario(bars, 20, 20, '100.0526315789473684210526315789473684211');
    expect(above.scenario.positionVsSma).toBe('above');
    expect(above.scenario.nextAboveSma).toBe('match');
  });
});

describe('next-close scenario: TEST_PLAN §2 fixture (120 then nineteen 100s, N=20)', () => {
  // previous SMA = (120 + 19·100)/20 = 2020/20 = 101; anchor 100·20 = 2000 < 2020 → below
  // S = last 19 closes = 1900; boundary = 1900/19 = 100
  const bars = series(PLAN_CLOSES);

  it('boundary, previous SMA and prior position', () => {
    const b = nextCloseBoundary({ bars, anchorIndex: 19, period: 20, gapPolicy: 'require_covered_window' });
    expect(b.status).toBe('available');
    expect(decEq(b.precedingSum, '1900')).toBe(true);
    expect(decEq(b.boundary, '100')).toBe(true);
    expect(decEq(b.previousSma, '101')).toBe(true);
    expect(b.priorPosition).toBe('below');
    expect(b.inputBarIds).toHaveLength(20);
  });

  it('equality p·(N−1) = S is "at": not above and no upward cross (TC-015)', () => {
    // p = 100: 100·19 = 1900 = S; next SMA = (1900+100)/20 = 100
    const r = scenario(bars, 19, 20, '100');
    expect(r.scenario.positionVsSma).toBe('at');
    expect(r.scenario.nextAboveSma).toBe('no_match');
    expect(r.scenario.newUpwardCross).toBe('no_match');
    expect(decEq(r.scenario.hypotheticalSma, '100')).toBe(true);
    expect(r.status).toBe('complete');
  });

  it('prior below + p above the boundary is a new upward cross', () => {
    // p = 100.01: next SMA = 2000.01/20 = 100.0005; 100.01·19 = 1900.19 > 1900
    const r = scenario(bars, 19, 20, '100.01');
    expect(decEq(r.scenario.hypotheticalSma, '100.0005')).toBe(true);
    expect(r.scenario.positionVsSma).toBe('above');
    expect(r.scenario.nextAboveSma).toBe('match');
    expect(r.scenario.newUpwardCross).toBe('match');
  });

  it('p below the boundary: below, no match, no cross', () => {
    // p = 99.99: 99.99·19 = 1899.81 < 1900; next SMA = 1999.99/20 = 99.9995
    const r = scenario(bars, 19, 20, '99.99');
    expect(r.scenario.positionVsSma).toBe('below');
    expect(r.scenario.nextAboveSma).toBe('no_match');
    expect(r.scenario.newUpwardCross).toBe('no_match');
    expect(decEq(r.scenario.hypotheticalSma, '99.9995')).toBe(true);
  });
});

describe('next-close scenario: edge cases', () => {
  it('anchor exactly AT its prior SMA can still cross up (C[t−1] <= SMA[t−1])', () => {
    // N=3, closes 1,3,2: prior SMA = 6/3 = 2 = anchor close → at
    // S = 3 + 2 = 5, boundary 5/2 = 2.5; p = 3: 3·2 = 6 > 5 → above, new cross
    // hypothetical SMA = (5+3)/3 = 8/3 = 2.666…67 at 40 significant digits
    const bars = series(['1', '3', '2']);
    expect(nextCloseBoundary({ bars, anchorIndex: 2, period: 3, gapPolicy: 'require_covered_window' }).priorPosition).toBe('at');
    const r = scenario(bars, 2, 3, '3');
    expect(decEq(r.scenario.boundary, '2.5')).toBe(true);
    expect(r.scenario.hypotheticalSma).toBe('2.666666666666666666666666666666666666667');
    expect(r.scenario.newUpwardCross).toBe('match');
  });

  it('too few bars for S is insufficient_data everywhere (never no_match)', () => {
    // N=20 needs 19 closes for S; only 18 bars
    const bars = series(Array(18).fill('100'));
    const r = scenario(bars, 17, 20, '101');
    expect(r.status).toBe('insufficient_data');
    expect(r.scenario.positionVsSma).toBe('insufficient_data');
    expect(r.scenario.nextAboveSma).toBe('insufficient_data');
    expect(r.scenario.newUpwardCross).toBe('insufficient_data');
    expect(r.scenario.boundary).toBeNull();
    expect(r.scenario.hypotheticalSma).toBeNull();
    expect(r.scenario.reasons).toContain('INSUFFICIENT_WARMUP');
  });

  it('prior SMA unknown (exactly N−1 bars): nextAboveSma decided, newUpwardCross insufficient, status partial', () => {
    // N=20 with 19 bars of 100: S = 1900, boundary 100; the prior SMA needs a 20th close
    // p = 101: 101·19 = 1919 > 1900 → above / match
    const bars = series(Array(19).fill('100'));
    const r = scenario(bars, 18, 20, '101');
    expect(decEq(r.scenario.boundary, '100')).toBe(true);
    expect(r.scenario.positionVsSma).toBe('above');
    expect(r.scenario.nextAboveSma).toBe('match');
    expect(r.scenario.newUpwardCross).toBe('insufficient_data');
    expect(r.scenario.previousSma).toBeNull();
    expect(r.scenario.reasons).toContain('PRIOR_SMA_UNAVAILABLE');
    expect(r.status).toBe('partial');
    expect(r.scenario.inputBarIds).toHaveLength(19);
  });

  it('p <= 0 or not a decimal is unavailable (never false)', () => {
    const bars = series(PLAN_CLOSES);
    for (const p of ['0', '-5', 'abc']) {
      const r = scenario(bars, 19, 20, p);
      expect(r.status, p).toBe('unavailable');
      expect(r.scenario.positionVsSma).toBe('unavailable');
      expect(r.scenario.nextAboveSma).toBe('unavailable');
      expect(r.scenario.newUpwardCross).toBe('unavailable');
      expect(r.scenario.hypotheticalSma).toBeNull();
      expect(r.scenario.reasons).toContain('INVALID_ASSUMED_PRICE');
    }
  });

  it('a provisional anchor or an observation gap in the S window is insufficient under the defaults', () => {
    const forming = withQuality(series(PLAN_CLOSES), 19, FORMING);
    const r1 = scenario(forming, 19, 20, '101');
    expect(r1.status).toBe('insufficient_data');
    expect(r1.scenario.reasons).toContain('INPUT_NOT_RECONCILED');

    // b011 reports an observation gap (the server could not observe the whole interval): the S window is not covered.
    const gap = withQuality(withGapBefore(series(PLAN_CLOSES), 10), 10, { ...SETTLED, observedCoverage: 'gap' });
    const r2 = scenario(gap, 19, 20, '101');
    expect(r2.status).toBe('insufficient_data');
    expect(r2.scenario.reasons).toContain('WINDOW_NOT_COVERED');
    // Without the gap flag the same skipped minute between provider bars is a provider-declared closure: covered.
    expect(scenario(withGapBefore(series(PLAN_CLOSES), 10), 19, 20, '101').status).toBe('complete');
    // available_bars does not assert coverage, so the same bars evaluate (boundary 100 as above)
    const r3 = scenario(gap, 19, 20, '101', 'available_bars');
    expect(decEq(r3.scenario.boundary, '100')).toBe(true);
  });

  it('observations after the anchor are not inputs', () => {
    const base = scenario(series(PLAN_CLOSES), 19, 20, '100.01');
    const later = scenario(series([...PLAN_CLOSES, '5000', '1']), 19, 20, '100.01');
    expect(later).toEqual(base);
  });

  it('an anchor outside the bar array is insufficient_data with ANCHOR_NOT_IN_SNAPSHOT', () => {
    const r = scenario(series(PLAN_CLOSES), 25, 20, '101');
    expect(r.status).toBe('insufficient_data');
    expect(r.scenario.reasons).toContain('ANCHOR_NOT_IN_SNAPSHOT');
  });

  it('the hypothetical close never enters the bar array (TC-016 at engine level)', () => {
    const bars = series(DOCS_CLOSES);
    const before = JSON.stringify(bars);
    scenario(bars, 20, 20, '101.00');
    scenario(bars, 20, 20, '5');
    expect(JSON.stringify(bars)).toBe(before);
    expect(bars).toHaveLength(21);
  });
});
