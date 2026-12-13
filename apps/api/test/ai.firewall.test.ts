// Number firewall rules (review fixes): signed comparison, no label digits in the pool, parameter context, what tool
// results contribute (structural periods, prose magnitudes), literal forms (.5%, USD120.5, 3x, 1.5M, glued suffixes
// read whole), dates and times, bounded work, and unknown or ambiguous {{fact:…}} tokens. Every expectation below is
// written out by hand from the sentence under test.
import type { AgentFact } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { applyNumberFirewall, extractLiterals, MAX_FIREWALL_CHARS, ReferenceNumbers } from '../src/ai/numberFirewall.ts';

const fact = (id: string, value: string, label = id, unit = 'USD'): AgentFact => ({ id, label, value, unit, barIds: ['b1'] });

/** The pool an agent turn builds: fact values plus the parameters of the indicators it computed (never labels). */
function poolFor(ledger: readonly AgentFact[]): ReferenceNumbers {
  const refs = new ReferenceNumbers();
  for (const f of ledger) refs.add(f.value);
  refs.addParam('sma', 20);
  refs.addParam('rsi', 14);
  refs.addParam('ema', 50);
  refs.addParam('bb', 20);
  refs.addParam('bbk', '2');
  return refs;
}

const check = (answer: string, refs: ReferenceNumbers, ledger: readonly AgentFact[] = []) => applyNumberFirewall({ answer, ledger, references: refs }).numberCheck;

describe('signed comparison', () => {
  const ledger = [fact('changePct', '-3.125', 'Change over the loaded window', '%'), fact('gapPct', '0.3112', 'Distance from SMA20', '%')];
  const refs = poolFor(ledger);

  it('an explicit sign must match the signed value: a sign flip is unverified', () => {
    expect(check('It is +3.125% over the window.', refs)).toEqual({ verified: 0, total: 1, unverified: ['+3.125%'] });
    expect(check('The gap is -0.3112%.', refs)).toEqual({ verified: 0, total: 1, unverified: ['-0.3112%'] });
    expect(check('It is -3.125% over the window.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
    expect(check('It is −3.125% over the window.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
    expect(check('The gap is +0.3112%.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
  });

  it('an unsigned literal states direction in words and matches the magnitude', () => {
    expect(check('The price fell 3.125% over the window.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
  });

  it('the person may quote their own numbers with either sign', () => {
    const own = poolFor(ledger);
    own.addLoose('What if it drops 7.5%?');
    expect(check('A drop of -7.5% would ...', own)).toEqual({ verified: 1, total: 1, unverified: [] });
  });
});

describe('fact labels are not a source of numbers', () => {
  // Labels that used to seed the pool: "SMA20 …", "RSI14 (Wilder) …", "EMA50 …", "Bollinger(20, 2) upper band".
  const ledger = [
    fact('sma', '100.5', 'SMA20 at the last bar'),
    fact('rsi', '61.25', 'RSI14 (Wilder) at the last bar', 'index'),
    fact('ema50', '99.75', 'EMA50 at the last bar'),
    fact('bb20.upper', '103.1', 'Bollinger(20, 2) upper band'),
  ];
  const refs = poolFor(ledger);

  it('bare indicator periods and k do not verify unrelated claims', () => {
    expect(check('The close is 2% above the SMA.', refs)).toEqual({ verified: 0, total: 1, unverified: ['2%'] });
    expect(check('RSI is 50, neutral.', refs)).toEqual({ verified: 0, total: 1, unverified: ['50'] });
    expect(check('It fell 14% from the high.', refs)).toEqual({ verified: 0, total: 1, unverified: ['14%'] });
    expect(check('The SMA is 20.', refs)).toEqual({ verified: 0, total: 1, unverified: ['20'] });
  });

  it('a parameter is verified only where it names that indicator', () => {
    const r = check('The Bollinger(20, 2) upper band is {{fact:bb20.upper}}; the 14-period RSI is {{fact:rsi}}; the EMA 50 is {{fact:ema50}}.', refs, ledger);
    // 20 (bb period), 2 (bb k), 14 (rsi period), 50 (ema period) and three tokens.
    expect(r).toEqual({ verified: 7, total: 7, unverified: [] });
    // "RSI 50" names an RSI period of 50, which this turn did not compute (its RSI period is 14).
    expect(check('RSI 50 is overbought.', refs)).toEqual({ verified: 0, total: 1, unverified: ['50'] });
    expect(check('SMA(37) crossed.', refs)).toEqual({ verified: 0, total: 1, unverified: ['37'] });
    expect(check('Bollinger(20, 2.5) bands.', refs)).toEqual({ verified: 1, total: 2, unverified: ['2.5'] });
  });

  it('window words name a period; k words name the band width', () => {
    // Periods computed this turn: 20 (SMA, BB), 14 (RSI), 50 (EMA); band width k = 2.
    expect(check('The SMA period is 20, over the last 20 bars, with k of 2.', refs)).toEqual({ verified: 3, total: 3, unverified: [] });
    expect(check('A lookback of 37 and a multiplier of 3.', refs)).toEqual({ verified: 0, total: 2, unverified: ['37', '3'] });
    // A sentence-ending period is punctuation, not a fraction; "SMA 100.5" is a value, not a period.
    expect(check('Price is above the SMA 20.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
    expect(check('Price is above the SMA 100.5.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
    expect(check('Price is above the SMA 100.6.', refs)).toEqual({ verified: 0, total: 1, unverified: ['100.6'] });
  });

  it('a rule window from a tool call counts as a parameter', () => {
    const r = poolFor(ledger);
    r.addJson({ query: { kind: 'sma_cross', period: 10, direction: 'up' }, matchCount: 3 });
    expect(check('The SMA 10 crossed 3 times.', r)).toEqual({ verified: 2, total: 2, unverified: [] });
    // The window is a parameter only, never a value.
    expect(check('It rose 10%.', r)).toEqual({ verified: 0, total: 1, unverified: ['10%'] });
  });

  it('", <number>" after a period is a Bollinger multiplier only; after SMA, EMA or RSI it is the next value', () => {
    const r = poolFor([fact('sma', '98.032'), fact('rsi', '61.25', 'RSI14', 'index'), fact('ema50', '99.75')]);
    // 20 (SMA period) and 98.032 (the SMA value).
    expect(check('SMA 20, 98.032.', r)).toEqual({ verified: 2, total: 2, unverified: [] });
    expect(check('RSI 14, 61.25 and EMA 50, 99.75.', r)).toEqual({ verified: 4, total: 4, unverified: [] });
    // A small number after "SMA 20," is a value too, so an invented one is caught rather than skipped as a parameter.
    expect(check('SMA 20, 2.5 above.', r)).toEqual({ verified: 1, total: 2, unverified: ['2.5'] });
    expect(check('Bollinger(20, 2) and BB (20, k=2).', r)).toEqual({ verified: 4, total: 4, unverified: [] });
  });

  it('tool-result labels do not add their digits either', () => {
    const r = new ReferenceNumbers();
    r.addJson({ facts: [{ id: 'bb20.upper', label: 'Bollinger(20, 2) upper band', value: '103.1', unit: 'USD' }] });
    expect(r.has('103.1')).toBe(true);
    expect(r.has('2')).toBe(false);
    expect(r.has('20')).toBe(false);
  });
});

describe('what a tool result contributes', () => {
  // The parts of a readSnapshot / evaluateRule result that used to verify unrelated claims, written as the service
  // writes them: structural periods, and engine prose that states a distance as a magnitude after "below".
  const toolResults = () => {
    const r = new ReferenceNumbers();
    r.addJson({
      chart: { smaPeriod: 20, rsiPeriod: 14, smaPosition: 'below' },
      summary: 'Last close is below SMA20 99.22 by 1.09 (1.099%).\nNo SMA20 crosses among 281 evaluated bars.\nCrosses in the window: 0 up, 0 down; 19 bars could not be evaluated.',
    });
    r.addJson({ rule: '5-bar return above +2.5%', query: { kind: 'return', intervals: 5, direction: 'up', thresholdPct: '2.5' } });
    return r;
  };

  it('structural periods verify only as parameters, never as values', () => {
    const r = toolResults();
    expect(check('The SMA is 20.', r)).toEqual({ verified: 0, total: 1, unverified: ['20'] });
    expect(check('It fell 14% from the high.', r)).toEqual({ verified: 0, total: 1, unverified: ['14%'] });
    expect(check('It moved 5 points.', r)).toEqual({ verified: 0, total: 1, unverified: ['5'] });
    // In context they are what they are: the SMA period, the RSI period, the return window.
    expect(check('The SMA 20 and the 14-period RSI; returns over 5 bars.', r)).toEqual({ verified: 3, total: 3, unverified: [] });
  });

  it('a distance in engine prose verifies by magnitude only; a sign the prose did not write is unverified', () => {
    const r = toolResults();
    expect(check('The close is 1.09 below the SMA (1.099%), which is 99.22.', r)).toEqual({ verified: 3, total: 3, unverified: [] });
    expect(check('The close is +1.09 versus the SMA.', r)).toEqual({ verified: 0, total: 1, unverified: ['+1.09'] });
    expect(check('The gap is -1.099%.', r)).toEqual({ verified: 0, total: 1, unverified: ['-1.099%'] });
    // Counts and windows written in prose: "281 evaluated bars" is a count; "19 bars" is a length.
    expect(check('281 bars were evaluated; 19 bars could not be.', r)).toEqual({ verified: 2, total: 2, unverified: [] });
    // A sign the prose did write is kept: the rule's threshold is +2.5%.
    expect(check('Returns above +2.5%.', r)).toEqual({ verified: 1, total: 1, unverified: [] });
  });

  it('a rule threshold is a magnitude: only the rule text gives it a sign', () => {
    // A downward return rule: R < -2.5%. The query and the operands carry the nonnegative magnitude "2.5".
    const r = new ReferenceNumbers();
    r.addJson({
      rule: '5-bar return below -2.5%',
      query: { kind: 'return', intervals: 5, direction: 'down', thresholdPct: '2.5' },
      lastMatches: [{ evidenceId: 'evd_x1', operands: { returnPct: '-3.1', thresholdPct: '2.5' }, result: '-3.1' }],
    });
    expect(check('Returns above +2.5% matched.', r)).toEqual({ verified: 0, total: 1, unverified: ['+2.5%'] });
    expect(check('Returns below -2.5% matched; the threshold is 2.5%.', r)).toEqual({ verified: 2, total: 2, unverified: [] });

    // readEvidence lists operands as { name, value, unit }: the same field rules apply.
    const e = new ReferenceNumbers();
    e.addJson({
      operands: [
        { name: 'returnPct', value: '-3.1', unit: '%' },
        { name: 'thresholdPct', value: '2.5', unit: '%' },
      ],
    });
    expect(check('A drop of -3.1% against a threshold of +2.5%.', e)).toEqual({ verified: 1, total: 2, unverified: ['+2.5%'] });
    expect(check('A drop of 3.1% against a threshold of 2.5%.', e)).toEqual({ verified: 2, total: 2, unverified: [] });
  });

  it('the engine’s full next-close boundary is accepted as printed', () => {
    const boundary = '100.8741352657004830917874396135265700483';
    const r = new ReferenceNumbers();
    r.addJson({ summary: `The next completed close would sit above SMA20 only if it is greater than ${boundary}.` });
    expect(check(`Above the SMA only if greater than ${boundary}.`, r)).toEqual({ verified: 1, total: 1, unverified: [] });
    // One digit fewer is a different (rounded) number.
    expect(check(`Above the SMA only if greater than ${boundary.slice(0, -1)}.`, r).verified).toBe(0);
  });
});

describe('literal forms', () => {
  it('counts leading-dot fractions, currency-glued, scaled and multiplier forms', () => {
    const empty = new ReferenceNumbers();
    expect(check('It is up .5% today.', empty)).toEqual({ verified: 0, total: 1, unverified: ['.5%'] });
    expect(check('Target: USD120.5', empty)).toEqual({ verified: 0, total: 1, unverified: ['120.5'] });
    expect(check('Volume was 1.5M and moved 3x.', empty)).toEqual({ verified: 0, total: 2, unverified: ['1.5M', '3x'] });

    const refs = new ReferenceNumbers();
    refs.add('0.5');
    refs.add('120.5');
    refs.add('1500000');
    refs.add('3');
    expect(check('It is up .5% today. Target: USD120.5, or 120.5EUR. Volume 1.5M, moved 3x.', refs)).toEqual({ verified: 5, total: 5, unverified: [] });
  });

  it('a glued suffix is read whole: never cut down to the small integer in front of it', () => {
    // Small integers that counts and parameters often supply: a truncated literal would verify against them.
    const small = new ReferenceNumbers();
    for (const v of ['0', '1', '2', '3']) small.add(v);
    const text = 'Volume 1.5MM, cap 2.5Bn, float 3.2mn, debt 1.5bln, yield 0.5pct, shares 2.5mil, spread 1.5Bps, move 1.5m, 2bars.';
    expect(check(text, small)).toEqual({
      verified: 0,
      total: 9,
      unverified: ['1.5MM', '2.5Bn', '3.2mn', '1.5bln', '0.5pct', '2.5mil', '1.5Bps', '1.5m', '2bars'],
    });

    // Known scale and unit words are applied: 1.5MM = 1,500,000, 2.5Bn = 2,500,000,000, 0.5pct = 0.5, 1.5Bps = 1.5.
    const exact = new ReferenceNumbers();
    for (const v of ['1500000', '2500000000', '3200000', '1500000000', '0.5', '2500000', '1.5']) exact.add(v);
    expect(check('Volume 1.5MM, cap 2.5Bn, float 3.2mn, debt 1.5bln, yield 0.5pct, shares 2.5mil, spread 1.5Bps.', exact)).toEqual({
      verified: 7,
      total: 7,
      unverified: [],
    });
    // A suffix with no known meaning never verifies, even when its digits are a known value ("1.5m": minutes or
    // millions?). Nothing is silently skipped either.
    expect(check('It moved 1.5m in 2bars and 1.5x.', exact)).toEqual({ verified: 1, total: 3, unverified: ['1.5m', '2bars'] });
    expect(extractLiterals('1.5m').map((l) => [l.raw, l.kind])).toEqual([['1.5m', 'opaque']]);
  });

  it('a dotted run is a date (not counted) or one opaque literal (counted, never verified), never skipped', () => {
    const small = new ReferenceNumbers();
    for (const v of ['0', '1', '2', '3', '5', '12', '98.03']) small.add(v);
    expect(check('Released 12.12.2026, again on 1.2.2026 and 2026.12.13.', small)).toEqual({ verified: 0, total: 0, unverified: [] });
    expect(check('Version 1.2.3, then 98.03.5 and 10.0.0.1.', small)).toEqual({ verified: 0, total: 3, unverified: ['1.2.3', '98.03.5', '10.0.0.1'] });
    // Not a valid day or month, or a two-digit year: not read as a date, so counted.
    expect(check('Codes 45.67.2026 and 1.12.20.', small)).toEqual({ verified: 0, total: 2, unverified: ['45.67.2026', '1.12.20'] });
    // Around a dotted run, ordinary numbers are still read.
    expect(check('It rose 3 points to 98.03 after 1.2.3 shipped.', small)).toEqual({ verified: 2, total: 3, unverified: ['1.2.3'] });
    expect(extractLiterals('-1.2.3%').map((l) => [l.raw, l.kind])).toEqual([['-1.2.3%', 'opaque']]);
  });

  it('an exponent is read whole, never as a separate small number', () => {
    const small = new ReferenceNumbers();
    for (const v of ['0', '1', '2', '3', '5']) small.add(v);
    expect(check('It is 1.5e-3 and 2e5.', small)).toEqual({ verified: 0, total: 2, unverified: ['1.5e-3', '2e5'] });
  });

  it('interval names, clock hours and glued indicator names are not quantities', () => {
    const empty = new ReferenceNumbers();
    expect(check('On the 5m, 4H and 1D charts at 10am and 3 pm, the 50MA and the 200DMA.', empty)).toEqual({ verified: 0, total: 0, unverified: [] });
  });

  it('a rounded scaled form is not the exact value', () => {
    const refs = new ReferenceNumbers();
    refs.add('1523456');
    // 1.5M is 1,500,000, not 1,523,456.
    expect(check('Volume was 1.5M.', refs)).toEqual({ verified: 0, total: 1, unverified: ['1.5M'] });
    expect(check('Volume was 1,523,456.', refs)).toEqual({ verified: 1, total: 1, unverified: [] });
  });

  it('dates, years, clock times, ISO timestamps, intervals and ordinals are not quantities', () => {
    const empty = new ReferenceNumbers();
    const ledger = [fact('lastClose', '101.25')];
    expect(check('In December 2026 the close was {{fact:lastClose}}.', empty, ledger)).toEqual({ verified: 1, total: 1, unverified: [] });
    expect(check('At 13:44 UTC on 2026-12-13T13:44:00Z (Dec 13, 2026; 13 December 2026; 12/13/2026), in 2026 and Q4 2026.', empty)).toEqual({
      verified: 0,
      total: 0,
      unverified: [],
    });
    expect(check('The 1h and 5min bars; the 3rd cross; 1:05 pm.', empty)).toEqual({ verified: 0, total: 0, unverified: [] });
    expect(extractLiterals('On December 20 the close was 5.').map((l) => l.raw)).toEqual(['5']);
  });
});

describe('bounded work', () => {
  // Each input made an earlier pattern backtrack quadratically ("k" + 40,000 spaces took 5–21 s and froze the API).
  // No absolute time is asserted. The check compares the cost of the same input at n and 8n characters: linear work
  // grows about 8x, quadratic work about 64x. Timing uses MINIMA over interleaved batches: interference (GC, other
  // processes, preemption) only ever adds time, so the fastest batch of each size is the closest to the true cost and
  // the ratio of minima does not drift with machine load. The bound of 32 is 4x from linear and 2x from quadratic.
  const N = 5_000;
  const batch = (run: () => void, reps: number) => {
    const t0 = performance.now();
    for (let i = 0; i < reps; i++) run();
    return performance.now() - t0;
  };
  /** How much the cost of `run` grows from an n-character input to an 8n-character one (ratio of minimum times). */
  const growth = (make: (n: number) => string, run: (text: string) => void) => {
    const small = make(N);
    const large = make(8 * N);
    run(small);
    run(large); // warm up both shapes (regex compilation, JIT)
    // Size the small batch so one batch takes at least ~2 ms; the large batch does 1/8 of the calls.
    let reps = 1;
    while (reps < 4096 && batch(() => run(small), reps) < 2) reps *= 2;
    const repsLarge = Math.max(1, Math.round(reps / 8));
    let minSmall = Infinity;
    let minLarge = Infinity;
    for (let i = 0; i < 15; i++) {
      minLarge = Math.min(minLarge, batch(() => run(large), repsLarge) / repsLarge);
      minSmall = Math.min(minSmall, batch(() => run(small), reps) / reps);
    }
    return { ratio: minLarge / minSmall, largeMs: minLarge };
  };
  /**
   * Linear growth, or a large input that is plainly cheap. A machine saturated by other work can inflate the ratio of
   * a linear pattern past the bound (GC hits the 8x input harder), but it cannot make a 40,000-character input take
   * 1 s at its fastest when the pattern is linear (about 1 ms here); the quadratic patterns took 5-21 s.
   */
  const expectBounded = (g: { ratio: number; largeMs: number }) => {
    if (g.ratio >= 32) expect(g.largeMs).toBeLessThan(1000);
  };
  const sp = (n: number) => ' '.repeat(n);
  const inputs: Array<[string, (n: number) => string]> = [
    ['k + spaces', (n) => `k${sp(n)}x`],
    ['multiplier + spaces', (n) => `multiplier${sp(n)}x`],
    ['window + spaces', (n) => `window${sp(n)}x`],
    ['period + spaces', (n) => `period${sp(n)}`],
    ['blank lines', (n) => `${'\n'.repeat(n)}x`],
    ['thousands groups', (n) => `1${',000'.repeat(n / 4)} x`],
    ['thousands groups + dotted tail', (n) => `1${',000'.repeat(n / 4)}.5 x`],
    ['Bollinger k + spaces', (n) => `BB (20,${sp(n)}k${sp(n)}x`],
    ['many lengths', (n) => '1 days '.repeat(n / 7)],
    ['many numbers', (n) => '2 '.repeat(n / 2)],
    ['one long dotted run', (n) => `${'1.'.repeat(n / 2)}x`],
    ['many dotted runs', (n) => '1.2.3 '.repeat(n / 6)],
  ];
  it.each(inputs)('%s', (_name, make) => {
    expectBounded(growth(make, (text) => extractLiterals(text)));
  }, 30_000);

  const cutInputs: Array<[string, (n: number) => string]> = [
    ['letters', (n) => 'a'.repeat(n)],
    ['digits', (n) => '9'.repeat(n)],
    ['letters, digits and dots', (n) => 'ab1.'.repeat(n / 4)],
    ['Chinese', (n) => '数'.repeat(n)],
  ];
  it.each(cutInputs)('cutting an answer without spaces: %s', (_name, make) => {
    const cut = (text: string) => applyNumberFirewall({ answer: text, ledger: [], references: new ReferenceNumbers(), maxChars: text.length / 2 });
    expectBounded(growth(make, cut));
  }, 30_000);

  it('reads numbers only in the text it returns, cut at a word boundary with an ellipsis', () => {
    const ledger = [fact('lastClose', '101.2345')];
    const refs = new ReferenceNumbers();
    refs.add('7');
    const answer = `Close {{fact:lastClose}} and 7 bars. ${'More text 12345 here. '.repeat(10)}`;
    const r = applyNumberFirewall({ answer, ledger, references: refs, maxChars: 40 });
    expect(r.answer).toBe('Close 101.2345 and 7 bars. More text…');
    expect(r.answer.length).toBeLessThanOrEqual(40);
    // 12345 is not shown, so it is not counted.
    expect(r.numberCheck).toEqual({ verified: 2, total: 2, unverified: [] });
    expect(r.facts.map((f) => f.id)).toEqual(['lastClose']);

    // A token that does not fit is left out whole (never half a value).
    const t = applyNumberFirewall({ answer: 'Price {{fact:lastClose}} today.', ledger, references: refs, maxChars: 10 });
    expect(t.answer).toBe('Price…');
    expect(t.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });
    expect(t.facts).toEqual([]);

    // A long answer is bounded even without a caller limit.
    const long = applyNumberFirewall({ answer: '1 '.repeat(MAX_FIREWALL_CHARS), ledger: [], references: refs });
    expect(long.answer.length).toBeLessThanOrEqual(MAX_FIREWALL_CHARS);
    expect(long.numberCheck.total).toBeLessThanOrEqual(MAX_FIREWALL_CHARS / 2);
  });

  it('text without spaces is cut hard: shortened, never emptied, never inside a number', () => {
    const refs = new ReferenceNumbers();
    refs.add('101.25');
    const cut = (answer: string, maxChars: number) => applyNumberFirewall({ answer, ledger: [], references: refs, maxChars });
    // 4,500 Chinese characters: 3,999 are kept and the ellipsis makes 4,000 (it used to come back empty).
    const long = cut('数'.repeat(4500), 4000);
    expect(long.answer).toBe(`${'数'.repeat(3999)}…`);
    expect(long.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });

    // Room for 33 characters lands inside "101.25": the whole number is dropped, never shown as "101".
    const cjk = '価'.repeat(30);
    const inside = cut(`${cjk}101.25${'円'.repeat(30)}`, 34);
    expect(inside.answer).toBe(`${cjk}…`);
    expect(inside.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });
    // Room for 37 ends after "101.25円": the number is whole, shown and verified.
    const after = cut(`${cjk}101.25${'円'.repeat(30)}`, 38);
    expect(after.answer).toBe(`${cjk}101.25円…`);
    expect(after.numberCheck).toEqual({ verified: 1, total: 1, unverified: [] });

    // A space early in the text is not a reason to drop the rest: "答え:" alone would lose almost everything.
    const early = cut(`答え: ${'価'.repeat(100)}`, 50);
    expect(early.answer).toBe(`答え: ${'価'.repeat(45)}…`);
    // One long ASCII run: only the trailing number is dropped; a run of letters is cut where it must be.
    expect(cut(`${'x'.repeat(20)}12345yyy`, 24).answer).toBe(`${'x'.repeat(20)}…`);
    expect(cut('y'.repeat(50), 11).answer).toBe(`${'y'.repeat(10)}…`);
    // A surrogate pair (emoji) is never split.
    expect(cut('😀'.repeat(10), 6).answer).toBe('😀😀…');
    // The one case with nothing to show: a single number longer than the room (never half of it).
    expect(cut('9'.repeat(50), 10).answer).toBe('');
    // Space-separated prose is still cut at a word boundary, also right after a substituted value.
    expect(cut('Close 101.25 then more words follow here.', 20).answer).toBe('Close 101.25 then…');
    const ledger = [fact('lastClose', '101.2345')];
    expect(applyNumberFirewall({ answer: 'Close {{fact:lastClose}} about the rest.', ledger, references: refs, maxChars: 18 }).answer).toBe('Close 101.2345…');
  });
});

describe('fact tokens', () => {
  const ledger = [fact('lastClose', '101.2345'), fact('sma', '100.987654321', 'SMA20 at the last bar'), fact('rsi', '55.5', 'RSI14 (Wilder) at the last bar', 'index')];

  it('an unknown token stays as a visible placeholder and is listed as unverified', () => {
    const r = applyNumberFirewall({ answer: 'Close {{fact:lastClose}}, odd {{ fact : nope }} value.', ledger, references: new ReferenceNumbers() });
    expect(r.answer).toBe('Close 101.2345, odd {{fact:nope}} value.');
    expect(r.numberCheck).toEqual({ verified: 1, total: 2, unverified: ['{{fact:nope}}'] });
    expect(r.facts.map((f) => f.id)).toEqual(['lastClose']);
  });

  it('resolves a mis-cased id and the chart-period aliases to the one matching fact', () => {
    const r = applyNumberFirewall({
      answer: 'The SMA20 is {{fact:sma20}}, RSI {{fact:rsi14}} and the last close {{fact:lastclose}}.',
      ledger,
      references: new ReferenceNumbers(),
      aliases: { sma20: 'sma', rsi14: 'rsi' },
    });
    expect(r.answer).toBe('The SMA20 is 100.987654321, RSI 55.5 and the last close 101.2345.');
    expect(r.numberCheck).toEqual({ verified: 3, total: 3, unverified: [] });
    expect(r.facts.map((f) => f.id).sort()).toEqual(['lastClose', 'rsi', 'sma']);
  });

  it('without an alias, an invented id is kept and flagged rather than deleted', () => {
    const r = applyNumberFirewall({ answer: 'The SMA20 is {{fact:sma20}}.', ledger, references: new ReferenceNumbers() });
    expect(r.answer).toBe('The SMA20 is {{fact:sma20}}.');
    expect(r.numberCheck).toEqual({ verified: 0, total: 1, unverified: ['{{fact:sma20}}'] });
  });

  it('an id that names two facts is ambiguous and never substituted', () => {
    const dup = [fact('bb20.upper', '109.8468', 'Bollinger(20, 2.5) upper band'), fact('bb20.upper', '108.8918', 'Bollinger(20, 2) upper band')];
    const r = applyNumberFirewall({ answer: 'Upper band {{fact:bb20.upper}}.', ledger: dup, references: new ReferenceNumbers() });
    expect(r.answer).toBe('Upper band {{fact:bb20.upper}}.');
    expect(r.numberCheck).toEqual({ verified: 0, total: 1, unverified: ['{{fact:bb20.upper}}'] });
    expect(r.facts).toEqual([]);
  });
});
