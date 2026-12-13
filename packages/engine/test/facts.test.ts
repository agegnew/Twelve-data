import { describe, expect, it } from 'vitest';
import type { Bar } from '@trace/contracts';
import { bollingerFactPrefix, chartFactsText, D, describeChart, nextCloseScenario, type ChartFacts } from '../src/index.ts';
import { FORMING, series, STRICT, withQuality } from './helpers.ts';

// b001 O10 H10.5 L9.5 C10 · b002 O10 H11.2 L9.8 C11 · b003 O11 H11 L7.5 C8 · b004 O8 H12.5 L8 C12
const BARS = series([
  { open: '10', high: '10.5', low: '9.5', close: '10' },
  { open: '10', high: '11.2', low: '9.8', close: '11' },
  { open: '11', high: '11', low: '7.5', close: '8' },
  { open: '8', high: '12.5', low: '8', close: '12' },
]);
const IDENTITY = { symbol: 'DEMO/USD', interval: '1min', source: 'synthetic fixture' };

function describe4(bars: Bar[] = BARS, extra: Partial<Parameters<typeof describeChart>[0]> = {}) {
  return describeChart({ bars, unit: 'USD', smaPeriod: 2, rsiPeriod: 2, policy: STRICT, maxEvents: 5, ...extra });
}

describe('describeChart: hand-checked facts for a four-bar fixture (SMA2, RSI2)', () => {
  const f = describe4();

  it('ledger ids, values, units and bars', () => {
    // change 12−10 = 2, 2/10 = 20%; range high 12.5 (b004), low 7.5 (b003)
    // SMA2 = (8+12)/2 = 10; gap 12−10 = 2; 2/10 = 20%
    // RSI2: changes +1, −3, +4 → idx2 avgGain 0.5, avgLoss 1.5; idx3 avgGain (0.5+4)/2 = 2.25, avgLoss (1.5+0)/2 = 0.75
    //       → 100·2.25/3 = 75
    // next close (anchor b004, N=2): S = 12 (one close), boundary 12/1 = 12
    // last cross: up at b004 — prev close 8 <= prev SMA (11+8)/2 = 9.5, close 12 > SMA 10
    const rows = f.ledger.map((x) => [x.id, x.value, x.unit, x.barIds.join(',')]);
    expect(rows).toEqual([
      ['lastClose', '12', 'USD', 'b004'],
      ['lastSettledClose', '12', 'USD', 'b004'],
      ['change', '2', 'USD', 'b001,b004'],
      ['changePct', '20', '%', 'b001,b004'],
      ['rangeHigh', '12.5', 'USD', 'b004'],
      ['rangeLow', '7.5', 'USD', 'b003'],
      ['sma', '10', 'USD', 'b003,b004'],
      ['gap', '2', 'USD', 'b003,b004'],
      ['gapPct', '20', '%', 'b003,b004'],
      ['rsi', '75', 'index', 'b004'],
      ['nextCloseBoundary', '12', 'USD', 'b003,b004'],
      ['lastCross.previousClose', '8', 'USD', 'b003,b004'],
      ['lastCross.previousSma', '9.5', 'USD', 'b003,b004'],
      ['lastCross.currentClose', '12', 'USD', 'b003,b004'],
      ['lastCross.currentSma', '10', 'USD', 'b003,b004'],
    ]);
    expect(new Set(f.ledger.map((x) => x.id)).size).toBe(f.ledger.length);
  });

  it('position is decided by C·N vs the window sum: 12·2 = 24 > 20 → above', () => {
    expect(f.sma).toEqual({ period: 2, value: '10', gap: '2', gapPct: '20', position: 'above' });
  });

  it('cross events, most recent first, with counts', () => {
    // b003: down — prev close 11 >= prev SMA (10+11)/2 = 10.5 and 8 < (11+8)/2 = 9.5
    // b004: up (see above). b001/b002 lack the N+1 = 3 closes → insufficient
    expect(f.events.map((e) => [e.kind, e.barId, e.barsAgo, e.previousClose, e.previousSma, e.currentClose, e.currentSma])).toEqual([
      ['sma_cross_up', 'b004', 0, '8', '9.5', '12', '10'],
      ['sma_cross_down', 'b003', 1, '11', '10.5', '8', '9.5'],
    ]);
    expect(f.crossCounts).toEqual({ up: 1, down: 1, evaluated: 2, insufficient: 2 });
    expect(f.nextClose).toEqual({ period: 2, anchorBarId: 'b004', boundary: '12', priorPosition: 'above' });
  });

  it('extra indicators become facts (duplicates of the main SMA/RSI are skipped)', () => {
    const g = describe4(BARS, {
      indicators: [
        { kind: 'sma', period: 2 },
        { kind: 'rsi', period: 2 },
        { kind: 'ema', period: 4 },
        { kind: 'sma', period: 3 },
        { kind: 'bbands', period: 2, k: '2' },
      ],
    });
    const v = Object.fromEntries(g.ledger.map((x) => [x.id, x.value]));
    // EMA4 seed = (10+11+8+12)/4 = 41/4 = 10.25
    expect(v.ema4).toBe('10.25');
    // SMA3 = (11+8+12)/3 = 31/3 = 10.333… at 40 significant digits (2 integer + 38 decimals)
    expect(v.sma3).toBe('10.' + '3'.repeat(38));
    // Bollinger(2, 2) over (8, 12): mean 10, σ 2 → 14 / 10 / 6
    expect([v['bb2.upper'], v['bb2.mid'], v['bb2.lower']]).toEqual(['14', '10', '6']);
    expect(g.ledger.filter((x) => x.id === 'sma' || x.id === 'rsi')).toHaveLength(2);
    expect(v.sma2).toBeUndefined();
    expect(v.rsi2).toBeUndefined();
  });
});

describe('describeChart: exactness and honesty', () => {
  it('"at" only on exact equality, and display rounding never decides', () => {
    // N=3, closes 1,3,2: 2·3 = 6 = 1+3+2 → at
    expect(describeChart({ bars: series(['1', '3', '2']), unit: 'USD', smaPeriod: 3, rsiPeriod: 2, policy: STRICT, maxEvents: 0 }).sma.position).toBe('at');
    // N=3, closes 1,1,1.0000001: 1.0000001·3 = 3.0000003 > 3.0000001 → above, although both show as 1 at 6 decimals
    const f = describeChart({ bars: series(['1', '1', '1.0000001']), unit: 'USD', smaPeriod: 3, rsiPeriod: 2, policy: STRICT, maxEvents: 0 });
    expect(f.sma.position).toBe('above');
    const text = chartFactsText(f, IDENTITY);
    // gap = 1.0000001 − 1.0000000333… = 0.0000000666… → shown with 2 significant digits, never "by 0"
    expect(text).toContain('Last close is above SMA3 1 by 0.000000067');
    expect(text).not.toMatch(/by 0 /);
  });

  it('a forming last bar is labelled; settled facts and the next-close anchor use the last settled bar', () => {
    const bars = withQuality(series(['10', '11', '8', '12']), 3, FORMING);
    const f = describe4(bars);
    expect(f.last?.forming).toBe(true);
    expect(f.ledger[0]).toMatchObject({ id: 'lastClose', label: 'Last close (bar still forming)', value: '12' });
    expect(f.lastSettled).toEqual({ barId: 'b003', close: '8' });
    // anchor b003, N=2: S = 8 → boundary 8
    expect(f.nextClose).toMatchObject({ anchorBarId: 'b003', boundary: '8' });
  });

  it('a zero first close leaves the change percentage out instead of inventing one', () => {
    const f = describe4(series(['0', '1', '2']));
    expect(f.changeOverWindow).toMatchObject({ change: '2', changePct: null });
    expect(f.ledger.find((x) => x.id === 'changePct')).toBeUndefined();
    const text = chartFactsText(f, IDENTITY);
    expect(text).toContain('Change over the window: 2.');
    expect(text).not.toContain('unavailable%');
  });

  it('no bars: empty ledger, nothing invented', () => {
    const f = describe4([]);
    expect(f.ledger).toEqual([]);
    expect(f.sma.position).toBe('insufficient_data');
    expect(chartFactsText(f, IDENTITY)).toContain('0 bars loaded');
  });
});

describe('chartFactsText: every number shown is derivable from the facts', () => {
  /** Numbers the text may legitimately show: fact values (possibly rounded for display) and structural counts. */
  function candidates(f: ChartFacts): string[] {
    return [
      ...f.ledger.map((x) => x.value),
      // Only the SMA distance follows a direction word ("below … by 6.67 (6.25%)"), so only gap and gapPct may appear
      // as magnitudes. Every other signed fact (e.g. the change over the window) must keep its sign in the text.
      ...[f.sma.gap, f.sma.gapPct].filter((v): v is string => v !== null).map((v) => new D(v).abs().toString()),
      String(f.barCount),
      String(f.sma.period),
      String(f.rsi.period),
      ...(f.nextClose ? [String(f.nextClose.period)] : []),
      ...Object.values(f.crossCounts).map(String),
      ...f.events.map((e) => String(e.barsAgo)),
    ];
  }
  function derivable(token: string, values: string[]): boolean {
    const t = new D(token);
    return values.some((v) => {
      const d = new D(v);
      return d.eq(t) || [2, 3, 6].some((dp) => d.toDecimalPlaces(dp, D.ROUND_HALF_EVEN).eq(t)) || d.toSignificantDigits(2, D.ROUND_HALF_EVEN).eq(t);
    });
  }
  function numbersIn(text: string, f: ChartFacts, bars: Bar[]): string[] {
    let s = text;
    for (const v of [IDENTITY.symbol, IDENTITY.interval, IDENTITY.source, ...bars.map((b) => b.id)]) s = s.split(v).join(' ');
    return s.match(/-?\d+(?:\.\d+)?/g) ?? [];
  }

  const cases: Array<[string, Bar[], number]> = [
    ['four-bar fixture', BARS, 2],
    ['repeating decimals', series(['3', '2', '1', '4', '4.1', '3.7', '3.9']), 3],
    ['tiny gap', series(['1', '1', '1.0000001']), 3],
    ['forming last bar', withQuality(series(['10', '11', '8', '12', '12.3']), 4, FORMING), 2],
    ['below the average', series(['110', '110', '110', '110', '100']), 3],
  ];
  for (const [name, bars, period] of cases) {
    it(name, () => {
      const f = describeChart({ bars, unit: 'USD', smaPeriod: period, rsiPeriod: 2, policy: STRICT, maxEvents: 3 });
      const text = chartFactsText(f, IDENTITY);
      const values = candidates(f);
      const tokens = numbersIn(text, f, bars);
      expect(tokens.length).toBeGreaterThan(3);
      for (const tok of tokens) expect(derivable(tok, values), `"${tok}" in:\n${text}`).toBe(true);
    });
  }

  it('the guard itself: gap and gapPct may lose their sign, other signed facts may not', () => {
    // 110,110,110,110,100 with SMA3: change −10 (−9.0909…%), gap −20/3, gapPct −6.25
    const f = describeChart({ bars: series(['110', '110', '110', '110', '100']), unit: 'USD', smaPeriod: 3, rsiPeriod: 2, policy: STRICT, maxEvents: 3 });
    const values = candidates(f);
    expect(f.changeOverWindow).toMatchObject({ change: '-10' });
    expect(derivable('-10', values)).toBe(true);
    expect(derivable('-9.09', values)).toBe(true);
    // the change over the window printed without its sign would claim a rise
    expect(derivable('10', values)).toBe(false);
    expect(derivable('9.09', values)).toBe(false);
    // the SMA distance is printed as a magnitude after "below"
    expect(derivable('6.666667', values)).toBe(true);
    expect(derivable('6.25', values)).toBe(true);
  });
});

describe('Bollinger fact ids carry a non-default k, and every ledger id is unique', () => {
  it('bollingerFactPrefix keeps bb{period} for k = 2 however written, else bb{period}k{k}', () => {
    expect(bollingerFactPrefix(20, '2')).toBe('bb20');
    expect(bollingerFactPrefix(20, '2.0')).toBe('bb20');
    expect(bollingerFactPrefix(20, '2.5')).toBe('bb20k2.5');
    expect(bollingerFactPrefix(20, '2.50')).toBe('bb20k2.5');
    // normalized as new Decimal(k).toString(): leading zeros go too
    expect(bollingerFactPrefix(20, '02.50')).toBe('bb20k2.5');
    expect(bollingerFactPrefix(20, '002')).toBe('bb20');
    expect(bollingerFactPrefix(50, '1')).toBe('bb50k1');
    expect(bollingerFactPrefix(20, '0.5')).toBe('bb20k0.5');
    // the id stays inside the fact-token alphabet [A-Za-z0-9_.:-]
    expect(bollingerFactPrefix(20, '2.5')).toMatch(/^[A-Za-z0-9_.:-]+$/);
  });

  it('two bands of one period get distinct ids; repeats (2 vs 2.0, ema4 twice) are listed once', () => {
    // Last two closes 8, 12: mean 10, σ 2 → k=2: 14/10/6, k=1: 12/10/8, k=2.5: 15/10/5
    const g = describe4(BARS, {
      indicators: [
        { kind: 'bbands', period: 2, k: '2' },
        { kind: 'bbands', period: 2, k: '2.0' },
        { kind: 'bbands', period: 2, k: '1' },
        { kind: 'bbands', period: 2, k: '2.50' },
        { kind: 'ema', period: 4 },
        { kind: 'ema', period: 4 },
        { kind: 'sma', period: 3 },
        { kind: 'sma', period: 3 },
      ],
    });
    const ids = g.ledger.map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    const v = Object.fromEntries(g.ledger.map((x) => [x.id, x.value]));
    expect([v['bb2.upper'], v['bb2.mid'], v['bb2.lower']]).toEqual(['14', '10', '6']);
    expect([v['bb2k1.upper'], v['bb2k1.mid'], v['bb2k1.lower']]).toEqual(['12', '10', '8']);
    expect([v['bb2k2.5.upper'], v['bb2k2.5.mid'], v['bb2k2.5.lower']]).toEqual(['15', '10', '5']);
    expect(ids.filter((id) => id === 'ema4')).toHaveLength(1);
    expect(ids.filter((id) => id === 'sma3')).toHaveLength(1);
    expect(g.ledger.find((x) => x.id === 'bb2k2.5.upper')!.label).toBe('Bollinger(2, 2.50) upper band');
  });
});

describe('percentages are rounded once, and only over a positive base', () => {
  // Closes 110,110,110,110,100 with SMA3: window 110,110,100 → sum 320, SMA 320/3 = 106.666…
  // gap = 100 − 320/3 = −20/3 = −6.666…;  gapPct = 100·(3·100 − 320)/320 = −2000/320 = −6.25 exactly
  const f = describeChart({ bars: series(['110', '110', '110', '110', '100']), unit: 'USD', smaPeriod: 3, rsiPeriod: 2, policy: STRICT, maxEvents: 0 });

  it('gapPct is the exact −6.25 (not …−6.250…029), gap keeps 40 significant digits', () => {
    expect(f.sma.gapPct).toBe('-6.25');
    expect(f.sma.gap).toBe('-6.' + '6'.repeat(38) + '7');
    expect(f.sma.value).toBe('106.' + '6'.repeat(36) + '7');
    expect(f.sma.position).toBe('below');
    expect(f.ledger.find((x) => x.id === 'gapPct')!.value).toBe('-6.25');
  });

  it('the text gives the distance as a magnitude after the direction word', () => {
    const text = chartFactsText(f, IDENTITY);
    expect(text).toContain('Last close is below SMA3 106.666667 by 6.666667 (6.25%).');
    expect(text).not.toMatch(/by -/);
  });

  it('changePct is 100·(last − first)/first rounded once: 3 → 3.0000001 is 0.000003333… with forty 3s', () => {
    const g = describeChart({ bars: series(['3', '3.0000001']), unit: 'USD', smaPeriod: 2, rsiPeriod: 2, policy: STRICT, maxEvents: 0 });
    expect(g.changeOverWindow!.changePct).toBe('0.00000' + '3'.repeat(40));
  });

  it('a negative first close or a nonpositive SMA sum gives no percentage (never a sign-inverted one)', () => {
    // −10 → −5 rose by 5; 100·5/(−10) = −50 would claim a fall
    const g = describeChart({ bars: series(['-10', '-5']), unit: 'USD', smaPeriod: 2, rsiPeriod: 2, policy: STRICT, maxEvents: 0 });
    expect(g.changeOverWindow).toMatchObject({ change: '5', changePct: null });
    expect(g.ledger.find((x) => x.id === 'changePct')).toBeUndefined();
    // SMA2 of −10, −5 = −7.5; gap = −5 − (−7.5) = 2.5 (above), but no percentage of a negative base
    expect(g.sma).toEqual({ period: 2, value: '-7.5', gap: '2.5', gapPct: null, position: 'above' });
    expect(chartFactsText(g, IDENTITY)).toContain('Last close is above SMA2 -7.5 by 2.5.');
  });
});

describe('next-close threshold sentence states the engine boundary, not a display rounding', () => {
  it('SMA4 over 1.08, 1.08346, 1.08346, 1.08345: boundary 3.25037/3 = 1.0834566…, shown in full', () => {
    // S = 1.08346 + 1.08346 + 1.08345 = 3.25037; boundary = S/3 = 1.08345666… → 40 significant digits:
    // "1." + "08345" + thirty-three 6s + "7" (the 40th digit rounds up). Rounded to 6 dp it would read 1.083457, and a
    // close of exactly 1.083457 IS above the SMA: 1.083457·3 = 3.250371 > 3.25037, so "greater than 1.083457" is false.
    const bars = series(['1.08', '1.08346', '1.08346', '1.08345']);
    const f = describeChart({ bars, unit: 'USD', smaPeriod: 4, rsiPeriod: 2, policy: STRICT, maxEvents: 0 });
    const boundary = '1.08345' + '6'.repeat(33) + '7';
    expect(f.nextClose?.boundary).toBe(boundary);
    const text = chartFactsText(f, IDENTITY);
    expect(text).toContain(`only if it is greater than ${boundary}.`);
    expect(text).not.toContain('greater than 1.083457');
    expect(nextCloseScenario({ bars, anchorIndex: 3, period: 4, assumedNextClose: '1.083457', gapPolicy: 'require_covered_window' }).scenario.nextAboveSma).toBe('match');
  });
});
