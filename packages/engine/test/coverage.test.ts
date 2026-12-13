// require_covered_window across market closures and daily sessions (engine-coverage-closures,
// server-surfaces-daily-bars-never-evaluable). Every expected value is worked out by hand in the comments.
import { describe, expect, it } from 'vitest';
import type { Bar } from '@trace/contracts';
import { describeChart, ENGINE_VERSION, evaluateSmaCross, forwardOutcomes, nextCloseScenario } from '../src/index.ts';
import { coverageIndex, windowCoverageReason } from '../src/smaCross.ts';
import { asStream, daily, FORMING, intraday, operandMap, PROVISIONAL, PROVISIONAL_LOOSE_GAPS, SETTLED, series, STRICT, STREAM_ENDED, withQuality } from './helpers.ts';

const cross = (bars: Bar[], period: number, direction: 'up' | 'down', policy = STRICT) =>
  evaluateSmaCross({ bars, query: { kind: 'sma_cross', period, direction }, scope: { fromIndex: 0, toIndex: bars.length - 1 }, policy, unit: 'USD' });

// Stock-like daily sessions with a weekend: Thu 5, Fri 6, Mon 9, Tue 10, Wed 11, Thu 12 November 2026.
const STOCK_DAILY = daily([
  ['2026-11-05', '3'],
  ['2026-11-06', '2'],
  ['2026-11-09', '1'],
  ['2026-11-10', '4'],
  ['2026-11-11', '5'],
  ['2026-11-12', '2'],
]);

describe('daily (session_date) series are evaluable under the default policy', () => {
  // SMA3, closes 3,2,1,4,5,2. Endpoints 0..2 lack the N+1 = 4 closes.
  // t=3: up — prev close 1 <= prev SMA (3+2+1)/3 = 2, close 4 > (2+1+4)/3 = 7/3 → match
  // t=4: up — prev close 4 <= 7/3? no.   down — 4 >= 7/3, but 5 < (1+4+5)/3 = 10/3? no
  // t=5: up — prev close 5 <= 10/3? no.  down — 5 >= 10/3 and 2 < (4+5+2)/3 = 11/3 → match
  it('SMA3 over a weekend: hand-checked matches, not WINDOW_NOT_COVERED', () => {
    const up = cross(STOCK_DAILY, 3, 'up');
    expect(up.summary).toEqual({ endpoints: 6, evaluated: 3, matches: 1, noMatch: 2, insufficient: 3, unavailable: 0 });
    expect(up.status).toBe('partial');
    const e = up.endpoints[3]!;
    expect(e.status).toBe('match');
    expect(e.endpointBarId).toBe('d20261110');
    expect(e.inputBarIds).toEqual(['d20261105', 'd20261106', 'd20261109', 'd20261110']);
    expect(operandMap(e.operands)).toEqual({ previousClose: '1', previousSma: '2', currentClose: '4', currentSma: '2.333333333333333333333333333333333333333' });
    expect(up.endpoints.slice(0, 3).every((x) => x.reasons[0] === 'INSUFFICIENT_WARMUP')).toBe(true);

    const down = cross(STOCK_DAILY, 3, 'down');
    expect(down.endpoints.map((x) => x.status)).toEqual(['insufficient_data', 'insufficient_data', 'insufficient_data', 'no_match', 'no_match', 'match']);
  });

  it('consecutive calendar days (crypto) are covered as well', () => {
    // Same closes on Nov 1..6: identical statuses, the dates only need to increase.
    const crypto = daily(STOCK_DAILY.map((b, i) => [`2026-11-0${i + 1}`, b.close] as [string, string]));
    expect(cross(crypto, 3, 'up').summary).toMatchObject({ evaluated: 3, matches: 1 });
  });

  it('dates that do not increase, or a session date next to an instant, are never covered', () => {
    const repeated = daily([
      ['2026-11-09', '1'],
      ['2026-11-09', '2'],
    ]);
    expect(windowCoverageReason(repeated, 0, 1)).toBe('WINDOW_NOT_COVERED');
    const backwards = daily([
      ['2026-11-10', '1'],
      ['2026-11-09', '2'],
    ]);
    expect(windowCoverageReason(backwards, 0, 1)).toBe('WINDOW_NOT_COVERED');
    const mixed = [...daily([['2026-11-09', '1']]), ...intraday([['2026-11-10T00:00:00Z', '2']])];
    expect(windowCoverageReason(mixed, 0, 1)).toBe('WINDOW_NOT_COVERED');
  });

  it('a Trace-built (stream_aggregate) daily bar must be the next calendar day', () => {
    // Thu 12 → Fri 13 (stream, forming) is the next calendar day: covered. Fri 6 → Mon 9 with the Monday bar built from
    // stream ticks: the strict rule applies, and a skipped day cannot be told apart from a server outage.
    const nextDay = asStream(daily([['2026-11-12', '2'], ['2026-11-13', '3']]), [1], FORMING);
    expect(windowCoverageReason(nextDay, 0, 1)).toBeNull();
    const overWeekend = asStream(daily([['2026-11-06', '2'], ['2026-11-09', '3']]), [1], FORMING);
    expect(windowCoverageReason(overWeekend, 0, 1)).toBe('WINDOW_NOT_COVERED');
    // Month and year boundaries are calendar arithmetic: Nov 30 → Dec 1, Dec 31 → Jan 1.
    expect(windowCoverageReason(asStream(daily([['2026-11-30', '1'], ['2026-12-01', '1']]), [1]), 0, 1)).toBeNull();
    expect(windowCoverageReason(asStream(daily([['2026-12-31', '1'], ['2027-01-01', '1']]), [1]), 0, 1)).toBeNull();
  });

  it('next-close scenario on daily bars (was WINDOW_NOT_COVERED)', () => {
    // Nov 1..5 closes 100, 102, 101, 103, 104; N=3, anchor Nov 5 (index 4).
    // S = 103 + 104 = 207 → boundary 207/2 = 103.5. Prior SMA (101+103+104)/3 = 308/3; 104·3 = 312 > 308 → above.
    // p = 104: 104·2 = 208 > 207 → above / match; the anchor is already above, so no NEW upward cross.
    const bars = daily([
      ['2026-11-01', '100'],
      ['2026-11-02', '102'],
      ['2026-11-03', '101'],
      ['2026-11-04', '103'],
      ['2026-11-05', '104'],
    ]);
    const r = nextCloseScenario({ bars, anchorIndex: 4, period: 3, assumedNextClose: '104', gapPolicy: 'require_covered_window' });
    expect(r.status).toBe('complete');
    expect(r.scenario.boundary).toBe('103.5');
    expect(r.scenario.nextAboveSma).toBe('match');
    expect(r.scenario.newUpwardCross).toBe('no_match');
    // p = 103.5: 103.5·2 = 207 = S → "at", not above
    expect(nextCloseScenario({ bars, anchorIndex: 4, period: 3, assumedNextClose: '103.5', gapPolicy: 'require_covered_window' }).scenario.positionVsSma).toBe('at');
  });

  it('chart facts on daily bars count crosses and give a next-close boundary', () => {
    // Crosses as above: 1 up (Nov 10), 1 down (Nov 12), 3 evaluated, 3 warm-up.
    // Next close anchored at Nov 12, N=3: S = 5 + 2 = 7 → boundary 3.5; prior SMA 11/3, 2·3 = 6 < 11 → below.
    const f = describeChart({ bars: STOCK_DAILY, unit: 'USD', smaPeriod: 3, rsiPeriod: 2, policy: STRICT, maxEvents: 5 });
    expect(f.crossCounts).toEqual({ up: 1, down: 1, evaluated: 3, insufficient: 3 });
    expect(f.nextClose).toEqual({ period: 3, anchorBarId: 'd20261112', boundary: '3.5', priorPosition: 'below' });
  });

  it('forward outcomes over a weekend between daily provider bars are observed', () => {
    // Fri 6 close 2 → Mon 9 close 1: 100·(1 − 2)/2 = −50
    expect(forwardOutcomes(STOCK_DAILY, [1], [1], STRICT).perEndpoint[0]![0]).toEqual({ bars: 1, status: 'observed', toBarId: 'd20261109', returnPct: '-50' });
  });
});

describe('intraday provider bars across overnight and weekend closures', () => {
  // 1h bars: Thu 18:00, 19:00, 20:00 | overnight | Fri 14:00, 15:00 | weekend | Mon 14:00. Closes 10,10,10,9,12,13.
  const HOURLY = intraday([
    ['2026-11-05T18:00:00Z', '10'],
    ['2026-11-05T19:00:00Z', '10'],
    ['2026-11-05T20:00:00Z', '10'],
    ['2026-11-06T14:00:00Z', '9'],
    ['2026-11-06T15:00:00Z', '12'],
    ['2026-11-09T14:00:00Z', '13'],
  ]);

  it('SMA2 crosses whose windows span the closures are evaluated', () => {
    // t=2: up — 10 <= (10+10)/2 = 10, but 10 > 10 is false → no_match
    // t=3 (over the night): up — 10 <= 10, 9 > (10+9)/2 = 9.5? no.   down — 10 >= 10 and 9 < 9.5 → match
    // t=4 (window spans the night): up — 9 <= 9.5 and 12 > (9+12)/2 = 10.5 → match
    // t=5 (over the weekend): up — 12 <= 10.5? no.  down — 12 >= 10.5, 13 < (12+13)/2 = 12.5? no
    const up = cross(HOURLY, 2, 'up');
    expect(up.endpoints.map((e) => e.status)).toEqual(['insufficient_data', 'insufficient_data', 'no_match', 'no_match', 'match', 'no_match']);
    expect(operandMap(up.endpoints[4]!.operands)).toEqual({ previousClose: '9', previousSma: '9.5', currentClose: '12', currentSma: '10.5' });
    expect(up.summary).toMatchObject({ evaluated: 4, matches: 1, insufficient: 2 });
    const down = cross(HOURLY, 2, 'down');
    expect(down.endpoints.map((e) => e.status)).toEqual(['insufficient_data', 'insufficient_data', 'no_match', 'match', 'no_match', 'no_match']);
  });

  it('a stream_aggregate bar after the closure keeps the strict rule: WINDOW_NOT_COVERED', () => {
    // Monday's bar is Trace's own aggregate (ended, not reconciled): Fri 16:00 end ≠ Mon 14:00 start.
    const bars = asStream(HOURLY, [5], STREAM_ENDED);
    const r = cross(bars, 2, 'up', PROVISIONAL);
    expect(r.endpoints[5]!.status).toBe('insufficient_data');
    expect(r.endpoints[5]!.reasons).toEqual(['WINDOW_NOT_COVERED']);
    // Endpoints whose windows end before it are unaffected (t=4 still matches).
    expect(r.endpoints[4]!.status).toBe('match');
    // available_bars does not assert coverage: t=5 evaluates (12 <= 10.5 is false → no_match)
    expect(cross(bars, 2, 'up', PROVISIONAL_LOOSE_GAPS).endpoints[5]!.status).toBe('no_match');
  });

  it('two stream_aggregate minutes with a missing minute between them fail; contiguous ones pass', () => {
    const minutes = asStream(series(['1', '2', '3']), [0, 1, 2], STREAM_ENDED);
    expect(windowCoverageReason(minutes, 0, 2)).toBeNull();
    const gapped = minutes.map((b, i) => (i === 2 ? { ...b, time: { kind: 'instant' as const, timestamp: '2026-01-01T00:03:00Z' }, endAt: '2026-01-01T00:04:00Z' } : b));
    expect(windowCoverageReason(gapped, 0, 2)).toBe('WINDOW_NOT_COVERED');
    expect(windowCoverageReason(gapped, 0, 1)).toBeNull();
  });

  it('overlapping provider bars, an unknown interval end and an observation gap still fail', () => {
    // 14:00 bar (1h, ends 15:00) followed by a 14:30 bar: overlap → not covered
    const overlap = intraday([
      ['2026-11-06T14:00:00Z', '1'],
      ['2026-11-06T14:30:00Z', '2'],
    ]);
    expect(windowCoverageReason(overlap, 0, 1)).toBe('WINDOW_NOT_COVERED');
    const noEnd = series(['1', '2']).map((b, i) => (i === 0 ? { ...b, endAt: null } : b));
    expect(windowCoverageReason(noEnd, 0, 1)).toBe('UNKNOWN_INTERVAL_END');
    // the last bar's own end is not needed (no pair after it)
    expect(windowCoverageReason(series(['1', '2']).map((b, i) => (i === 1 ? { ...b, endAt: null } : b)), 0, 1)).toBeNull();
    const flagged = withQuality(series(['1', '2']), 1, { ...SETTLED, observedCoverage: 'gap' });
    expect(windowCoverageReason(flagged, 0, 1)).toBe('WINDOW_NOT_COVERED');
  });
});

describe('coverageIndex answers exactly like the window loop', () => {
  // A mixed array: contiguous minutes, a provider closure, a stream gap, an overlap, a null end, an observation gap.
  const base = series(Array.from({ length: 14 }, (_, i) => String(i + 1)));
  const shift = (b: Bar, minutes: number): Bar => {
    const t = Date.parse((b.time as { timestamp: string }).timestamp) + minutes * 60_000;
    return { ...b, time: { kind: 'instant', timestamp: new Date(t).toISOString() }, endAt: new Date(t + 60_000).toISOString() };
  };
  let bars = base.map((b, i) => (i >= 3 ? shift(b, 10) : b)); // provider closure before index 3
  bars = asStream(bars, [5, 6, 7]);
  bars = bars.map((b, i) => (i >= 7 ? shift(b, 1) : b)); // stream gap before index 7
  bars = bars.map((b, i) => (i === 9 ? { ...b, endAt: null } : b)); // unknown end at 9
  bars = withQuality(bars, 11, { ...SETTLED, observedCoverage: 'gap' }); // observation gap at 11
  bars = bars.map((b, i) => (i === 12 ? { ...b, endAt: new Date(Date.parse(b.endAt!) + 30_000).toISOString() } : b)); // overlap 12→13

  it('every window of the full index and of a sub-range index', () => {
    const full = coverageIndex(bars);
    const sub = coverageIndex(bars, 2, 11);
    let failures = 0;
    for (let from = 0; from < bars.length; from++) {
      for (let to = from; to < bars.length; to++) {
        const expected = windowCoverageReason(bars, from, to);
        if (expected) failures++;
        expect(full.reason(from, to), `${from}..${to}`).toBe(expected);
        expect(sub.reason(from, to), `sub ${from}..${to}`).toBe(expected);
      }
    }
    // not vacuous: each kind of failure occurs
    expect(failures).toBeGreaterThan(50);
    expect(full.reason(8, 10)).toBe('UNKNOWN_INTERVAL_END');
    expect(full.reason(6, 7)).toBe('WINDOW_NOT_COVERED');
    expect(full.reason(2, 3)).toBeNull();
    expect(full.reason(12, 13)).toBe('WINDOW_NOT_COVERED');
    // at index 11 the bar's own observation gap is reported before anything after it
    expect(full.reason(11, 13)).toBe('WINDOW_NOT_COVERED');
  });
});

it('the engine version changed with the coverage semantics, so stored evaluations are not reused', () => {
  expect(ENGINE_VERSION).not.toBe('trace-engine-0.1.0');
});
