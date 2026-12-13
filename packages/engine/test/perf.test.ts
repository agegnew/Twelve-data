// Full-series work stays linear: a 5,000-bar snapshot (the cap) with period-500 windows must not block the server's
// event loop for seconds (engine-quadratic-evaluation, security-*-cpu-dos).
//
// Two kinds of check:
// - Timings are measured and logged for a human to read, but asserted only against a generous bound (BUDGET_MS) with
//   an explicit test timeout (TIMEOUT_MS), so a full-suite run that loads every core does not fail them. Measured on
//   this laptop: about 0.3 s and 0.4 s for the two groups when quiet, and up to about 4.6 s and 6.8 s while other
//   test runs were loading the machine. The bound only catches a pathological slowdown.
// - The guard against a return to O(n·N) work is deterministic: it counts decimal operations, Date.parse calls and bar
//   reads (measureWork) and requires that a 20× longer window does not raise the count. An O(n·N) loop does about
//   16× more work at N = 400 than at N = 20 over 2,000 bars.
import { describe, expect, it } from 'vitest';
import type { Bar } from '@trace/contracts';
import { bollingerSeries, D, describeChart, evaluateQuery, evaluateSmaCross, forwardOutcomes } from '../src/index.ts';
import { series, STRICT } from './helpers.ts';

function bigSeries(n: number): Bar[] {
  let s = 12345;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  let p = 1_000_000; // 100.0000 in 1e-4 units
  return series(
    Array.from({ length: n }, () => {
      p = Math.max(10_000, p + Math.round((rnd() - 0.5) * 2_000));
      const close = (p / 10_000).toFixed(4);
      return { close, high: ((p + Math.round(rnd() * 500)) / 10_000).toFixed(4), low: ((p - Math.round(rnd() * 500)) / 10_000).toFixed(4) };
    }),
  );
}

/** Upper bound for each test's summed timings, chosen for a loaded full-suite run, not for a quiet laptop. */
const BUDGET_MS = 20_000;
const TIMEOUT_MS = 60_000;

const time = <T>(f: () => T): [T, number] => {
  const t0 = performance.now();
  const r = f();
  return [r, performance.now() - t0];
};

describe('5,000 bars, period 500: linear-time engine', () => {
  const bars = bigSeries(5000);
  const closes = bars.map((b) => b.close);
  const scope = { fromIndex: 0, toIndex: bars.length - 1 };

  it('SMA cross + Bollinger(500) + prior-high lookback 500: real results, timings logged, within the budget', () => {
    const [sma, tSma] = time(() => evaluateSmaCross({ bars, query: { kind: 'sma_cross', period: 500, direction: 'up' }, scope, policy: STRICT, unit: 'USD' }));
    const [bb, tBb] = time(() => bollingerSeries(closes, 500, '2'));
    const [ph, tPh] = time(() => evaluateQuery({ bars, query: { kind: 'prior_high_break', lookback: 500 }, scope, policy: STRICT, unit: 'USD' }));
    console.log(`[perf] 5000 bars: SMA500 cross ${tSma.toFixed(0)} ms, Bollinger(500) ${tBb.toFixed(0)} ms, prior-high 500 ${tPh.toFixed(0)} ms, total ${(tSma + tBb + tPh).toFixed(0)} ms (budget ${BUDGET_MS} ms)`);
    // results are real, not short-circuited
    expect(sma.summary.evaluated).toBe(4500);
    expect(bb.filter((x) => x !== null)).toHaveLength(4501);
    expect(ph.summary.evaluated).toBe(4500);
    expect(tSma + tBb + tPh).toBeLessThan(BUDGET_MS);
  }, TIMEOUT_MS);

  it('chart facts (both cross directions, Bollinger 500), forward outcomes and return k=500: timings logged, within the budget', () => {
    const [facts, tFacts] = time(() => describeChart({ bars, unit: 'USD', smaPeriod: 500, rsiPeriod: 14, policy: STRICT, maxEvents: 5, indicators: [{ kind: 'bbands', period: 500, k: '2' }, { kind: 'sma', period: 200 }, { kind: 'ema', period: 500 }] }));
    const endpoints = Array.from({ length: 1000 }, (_, i) => i * 4);
    const [, tOut] = time(() => forwardOutcomes(bars, endpoints, [1, 5, 20, 100, 500], STRICT));
    const [ret, tRet] = time(() => evaluateQuery({ bars, query: { kind: 'return', intervals: 500, direction: 'up', thresholdPct: '1' }, scope, policy: STRICT, unit: 'USD' }));
    console.log(`[perf] 5000 bars: describeChart SMA500 ${tFacts.toFixed(0)} ms, forwardOutcomes 1000×5 horizons ${tOut.toFixed(0)} ms, return k=500 ${tRet.toFixed(0)} ms, total ${(tFacts + tOut + tRet).toFixed(0)} ms (budget ${BUDGET_MS} ms)`);
    expect(facts.crossCounts.evaluated).toBe(4500);
    expect(ret.summary.evaluated).toBe(4500);
    expect(tFacts + tOut + tRet).toBeLessThan(BUDGET_MS);
  }, TIMEOUT_MS);
});

/**
 * Work done while running f, in three deterministic counts:
 * - decimal: decimal.js arithmetic and comparison calls. Every D context (D and the wider exact contexts cloned from
 *   it) shares one prototype, and lt/gt/eq/lte/gte all call cmp, so this sees all price arithmetic;
 * - dateParse: Date.parse calls (coverage checks between adjacent bars);
 * - barReads: element reads from a bars array wrapped by countedBars (eligibility and coverage loops).
 */
const COUNTED = ['plus', 'add', 'minus', 'sub', 'times', 'mul', 'div', 'dividedBy', 'cmp', 'comparedTo'] as const;
interface Work {
  decimal: number;
  dateParse: number;
  barReads: number;
  total: number;
}
let work: Work = { decimal: 0, dateParse: 0, barReads: 0, total: 0 };

function countedBars(bars: Bar[]): Bar[] {
  return new Proxy(bars, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) work.barReads++;
      return Reflect.get(target, key, receiver);
    },
  });
}

function measureWork(f: () => unknown): Work {
  const proto = Object.getPrototypeOf(new D(0)) as Record<string, (...args: unknown[]) => unknown>;
  const originals = COUNTED.map((name) => [name, proto[name]!] as const);
  const dateParse = Date.parse;
  work = { decimal: 0, dateParse: 0, barReads: 0, total: 0 };
  for (const [name, fn] of originals) {
    proto[name] = function (this: unknown, ...args: unknown[]) {
      work.decimal++;
      return fn.apply(this, args);
    };
  }
  Date.parse = (s: string) => {
    work.dateParse++;
    return dateParse(s);
  };
  try {
    f();
  } finally {
    for (const [name, fn] of originals) proto[name] = fn;
    Date.parse = dateParse;
  }
  return { ...work, total: work.decimal + work.dateParse + work.barReads };
}

describe('work does not grow with the window length (deterministic operation counts)', () => {
  // The engine before the linear rewrite (O(n·N)) did 9–16× more work at N = 400 than at N = 20 on every row below;
  // the linear engine stays flat (checked by running these counts against that earlier source).
  const n = 2000;
  const raw = bigSeries(n);
  const bars = countedBars(raw);
  const closes = raw.map((b) => b.close);
  const scope = { fromIndex: 0, toIndex: n - 1 };
  const endpoints = Array.from({ length: 500 }, (_, i) => i * 4);
  const cases: Array<[string, (N: number) => unknown]> = [
    ['SMA cross', (N) => evaluateSmaCross({ bars, query: { kind: 'sma_cross', period: N, direction: 'up' }, scope, policy: STRICT, unit: 'USD' })],
    ['Bollinger', (N) => bollingerSeries(closes, N, '2')],
    ['prior-high break', (N) => evaluateQuery({ bars, query: { kind: 'prior_high_break', lookback: N }, scope, policy: STRICT, unit: 'USD' })],
    ['return over N intervals', (N) => evaluateQuery({ bars, query: { kind: 'return', intervals: N, direction: 'up', thresholdPct: '1' }, scope, policy: STRICT, unit: 'USD' })],
    ['chart facts', (N) => describeChart({ bars, unit: 'USD', smaPeriod: N, rsiPeriod: N, policy: STRICT, maxEvents: 5, indicators: [{ kind: 'bbands', period: N, k: '2' }, { kind: 'sma', period: N }, { kind: 'ema', period: N }] })],
    ['forward outcomes', (N) => forwardOutcomes(bars, endpoints, [1, 5, N], STRICT)],
  ];

  it('the counters see the work and are removed afterwards', () => {
    const proto = Object.getPrototypeOf(new D(0)) as Record<string, unknown>;
    const before = COUNTED.map((name) => proto[name]);
    const parse = Date.parse;
    // 1 + 2 (plus), 3 > 2 (gt → cmp), 3 / 3 (div); one Date.parse; bars[0] and bars[1] read once each
    const w = measureWork(() => {
      void (new D(1).plus(2).gt(2) && new D(3).div(3));
      Date.parse('2026-01-01T00:00:00Z');
      void bars[0]!.close;
      void bars[1]!.close;
    });
    expect(w).toEqual({ decimal: 3, dateParse: 1, barReads: 2, total: 6 });
    expect(COUNTED.map((name) => proto[name])).toEqual(before);
    expect(Date.parse).toBe(parse);
  });

  for (const [name, run] of cases) {
    it(`${name}: N = 400 needs no more work than N = 20 (an O(n·N) loop would need ~16×)`, () => {
      const short = measureWork(() => run(20));
      const long = measureWork(() => run(400));
      console.log(`[ops] ${name} over ${n} bars: N=20 ${JSON.stringify(short)}, N=400 ${JSON.stringify(long)}`);
      expect(short.total).toBeGreaterThan(n); // the work really ran
      expect(long.total).toBeLessThan(short.total * 1.5);
      expect(long.total).toBeLessThan(100 * n);
    }, TIMEOUT_MS);
  }
});
