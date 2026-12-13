// The O(n) evaluators (rolling sums, range counts, monotonic deque, BigInt square root) against straightforward
// per-endpoint references written here from the definitions, on deterministic pseudo-random series that include
// invalid prices, unsettled bars, coverage breaks and tied highs.
import DecimalBase from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { Bar, Policy } from '@trace/contracts';
import { bollingerSeries, D, evaluateQuery, evaluateSmaCross, evaluateSmaCrossBoth, isEligible, smaSeries, sqrtDecimal, type CollectionEvaluation, type EndpointResult } from '../src/index.ts';
import { windowCoverageReason } from '../src/smaCross.ts';
import { asStream, FORMING, LOOSE_GAPS, PROVISIONAL, series, SETTLED, STRICT, withQuality } from './helpers.ts';

// The per-endpoint references are deliberately slow (O(n·N) at 120 digits): a few seconds each under full-suite load,
// so every describe below gets an explicit timeout instead of the 5 s default.
const HEAVY_TIMEOUT_MS = 30_000;

// A reference context far wider than any sum here, so the references never round before the final division.
const W =DecimalBase.clone({ precision: 120, rounding: DecimalBase.ROUND_HALF_EVEN, toExpNeg: -200, toExpPos: 200 });

function lcg(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

/** n bars with 0–4 decimal closes around 100, a few invalid closes/highs, a FORMING bar, a stream gap. */
function messySeries(n: number, seed: number): Bar[] {
  const rnd = lcg(seed);
  let p = 100;
  const specs = Array.from({ length: n }, (_, i) => {
    p = Math.max(1, p + (rnd() - 0.5) * 4);
    const dp = Math.floor(rnd() * 5);
    const close = i % 97 === 50 ? 'n/a' : p.toFixed(dp);
    // highs repeat often (ties) and are sometimes written with a trailing zero ("103" vs "103.0")
    const hi = Math.round(p + rnd() * 3);
    const high = i % 89 === 70 ? 'bad' : rnd() < 0.3 ? `${hi}.0` : String(hi);
    return { close, high, low: '0.5', open: close === 'n/a' ? '1' : close };
  });
  let bars = series(specs);
  bars = withQuality(bars, Math.floor(n / 3), FORMING);
  bars = withQuality(bars, Math.floor(n / 2), { ...SETTLED, observedCoverage: 'gap' });
  // Two stream aggregates with a missing minute between them, two thirds in.
  const k = Math.floor((2 * n) / 3);
  bars = asStream(bars, [k, k + 1]);
  bars = bars.map((b, i) => {
    if (i <= k || b.time.kind !== 'instant') return b;
    const t = Date.parse(b.time.timestamp) + 60_000;
    return { ...b, time: { kind: 'instant', timestamp: new Date(t).toISOString().replace('.000Z', 'Z') }, endAt: new Date(t + 60_000).toISOString().replace('.000Z', 'Z') };
  });
  return bars;
}

const parse = (s: string): InstanceType<typeof W> | null => (/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(s) ? new W(s) : null);

/** Per-endpoint SMA-cross reference: fresh sums of N+1 closes, checks in the documented order. */
function referenceSmaCross(bars: Bar[], N: number, direction: 'up' | 'down', policy: Policy, from: number, to: number): EndpointResult[] {
  const out: EndpointResult[] = [];
  const formulaId = direction === 'up' ? 'sma_cross_up_v1' : 'sma_cross_down_v1';
  for (let t = from; t <= to; t++) {
    const base = { endpointIndex: t, endpointBarId: bars[t]!.id, formulaId };
    const start = t - N;
    if (start < 0) {
      out.push({ ...base, status: 'insufficient_data', inputBarIds: [], operands: [], reasons: ['INSUFFICIENT_WARMUP'] });
      continue;
    }
    const inputBarIds = bars.slice(start, t + 1).map((b) => b.id);
    if (bars.slice(start, t + 1).some((b) => !isEligible(b, policy))) {
      out.push({ ...base, status: 'insufficient_data', inputBarIds, operands: [], reasons: ['INPUT_NOT_RECONCILED'] });
      continue;
    }
    const cov = policy.gapPolicy === 'require_covered_window' ? windowCoverageReason(bars, start, t) : null;
    if (cov) {
      out.push({ ...base, status: 'insufficient_data', inputBarIds, operands: [], reasons: [cov] });
      continue;
    }
    const c = bars.slice(start, t + 1).map((b) => parse(b.close));
    if (c.some((v) => v === null)) {
      out.push({ ...base, status: 'unavailable', inputBarIds, operands: [], reasons: ['INVALID_PRICE'] });
      continue;
    }
    let prevSum = new W(0);
    let curSum = new W(0);
    for (let i = 0; i < N; i++) prevSum = prevSum.plus(c[i]!);
    for (let i = 1; i <= N; i++) curSum = curSum.plus(c[i]!);
    // SMA[t-1] = prevSum/N, SMA[t] = curSum/N; compare without dividing
    const prevC = c[N - 1]!.times(N);
    const curC = c[N]!.times(N);
    const matched = direction === 'up' ? prevC.lte(prevSum) && curC.gt(curSum) : prevC.gte(prevSum) && curC.lt(curSum);
    out.push({
      ...base,
      status: matched ? 'match' : 'no_match',
      inputBarIds,
      operands: [
        { name: 'previousClose', value: bars[t - 1]!.close, unit: 'USD' },
        { name: 'previousSma', value: new D(prevSum.toFixed()).div(N).toString(), unit: 'USD' },
        { name: 'currentClose', value: bars[t]!.close, unit: 'USD' },
        { name: 'currentSma', value: new D(curSum.toFixed()).div(N).toString(), unit: 'USD' },
      ],
      reasons: [],
    });
  }
  return out;
}

describe('evaluateSmaCross (rolling) equals the per-endpoint reference', { timeout: HEAVY_TIMEOUT_MS }, () => {
  const bars = messySeries(400, 11);
  for (const policy of [STRICT, LOOSE_GAPS, PROVISIONAL]) {
    for (const N of [1, 2, 5, 20, 50]) {
      for (const direction of ['up', 'down'] as const) {
        it(`N=${N} ${direction} ${policy.barPolicy}/${policy.gapPolicy}`, () => {
          for (const [from, to] of [
            [0, bars.length - 1],
            [137, 290],
            [399, 399],
          ] as const) {
            const got = evaluateSmaCross({ bars, query: { kind: 'sma_cross', period: N, direction }, scope: { fromIndex: from, toIndex: to }, policy, unit: 'USD' });
            expect(got.endpoints).toEqual(referenceSmaCross(bars, N, direction, policy, from, to));
          }
        });
      }
    }
  }

  it('the series is not vacuous: matches, unavailable and each insufficient reason all occur', () => {
    const run = (policy: Policy) => evaluateSmaCross({ bars, query: { kind: 'sma_cross', period: 5, direction: 'up' }, scope: { fromIndex: 0, toIndex: bars.length - 1 }, policy, unit: 'USD' });
    const r = run(STRICT);
    const reasons = new Set(r.endpoints.flatMap((e) => e.reasons));
    expect(r.summary.matches).toBeGreaterThan(5);
    expect(r.summary.unavailable).toBeGreaterThan(0);
    // the stream gap is reached only when the (unreconciled) stream bars are eligible
    expect(run(PROVISIONAL).endpoints.filter((e) => e.reasons.includes('WINDOW_NOT_COVERED')).length).toBeGreaterThan(5);
    for (const code of ['INSUFFICIENT_WARMUP', 'INPUT_NOT_RECONCILED', 'WINDOW_NOT_COVERED', 'INVALID_PRICE']) expect(reasons.has(code), code).toBe(true);
  });

  it('the one-pass up/down variant equals two single-direction evaluations', () => {
    const input = { bars, scope: { fromIndex: 0, toIndex: bars.length - 1 }, policy: STRICT, unit: 'USD' };
    const both = evaluateSmaCrossBoth({ ...input, period: 7 });
    const strip = (r: CollectionEvaluation) => JSON.parse(JSON.stringify(r));
    expect(strip(both.up)).toEqual(strip(evaluateSmaCross({ ...input, query: { kind: 'sma_cross', period: 7, direction: 'up' } })));
    expect(strip(both.down)).toEqual(strip(evaluateSmaCross({ ...input, query: { kind: 'sma_cross', period: 7, direction: 'down' } })));
  });

  it('an invalid period is a programming error, not a silent result', () => {
    expect(() => evaluateSmaCross({ bars, query: { kind: 'sma_cross', period: 0, direction: 'up' }, scope: { fromIndex: 0, toIndex: 3 }, policy: STRICT, unit: 'USD' })).toThrow(RangeError);
  });
});

describe('prior-high break (monotonic deque) equals a left-to-right scan', { timeout: HEAVY_TIMEOUT_MS }, () => {
  const bars = messySeries(400, 23);
  /** max(H[t-N..t-1]) by scanning; the first bar holding the maximum is reported. */
  function scan(t: number, N: number): { status: string; priorHigh?: string } {
    if (parse(bars[t]!.close) === null) return { status: 'unavailable' };
    let max: InstanceType<typeof W> | null = null;
    let idx = -1;
    for (let i = t - N; i < t; i++) {
      const h = parse(bars[i]!.high);
      if (h === null) return { status: 'unavailable' };
      if (max === null || h.gt(max)) {
        max = h;
        idx = i;
      }
    }
    return { status: parse(bars[t]!.close)!.gt(max!) ? 'match' : 'no_match', priorHigh: bars[idx]!.high };
  }
  for (const N of [1, 3, 10, 60]) {
    it(`lookback ${N}`, () => {
      const r = evaluateQuery({ bars, query: { kind: 'prior_high_break', lookback: N }, scope: { fromIndex: 0, toIndex: bars.length - 1 }, policy: LOOSE_GAPS, unit: 'USD' });
      let evaluated = 0;
      for (const e of r.endpoints) {
        if (e.status === 'insufficient_data') continue;
        evaluated++;
        const ref = scan(e.endpointIndex, N);
        expect(e.status, `t=${e.endpointIndex}`).toBe(ref.status);
        if (ref.priorHigh) expect(e.operands[0], `t=${e.endpointIndex}`).toEqual({ name: 'priorHigh', value: ref.priorHigh, unit: 'USD' });
      }
      expect(evaluated).toBeGreaterThan(150);
    });
  }

  it('equal highs report the earliest bar (103 before 103.0), and an expired maximum leaves the window', () => {
    // N=2. t=2: max(103, 103.0) → first, "103"; t=3: window (103.0, 101) → "103.0"; t=4: window (101, 100) → 101.
    const b = series([
      { close: '1', high: '103' },
      { close: '1', high: '103.0' },
      { close: '1', high: '101' },
      { close: '1', high: '100' },
      { close: '102', high: '102' },
    ]);
    const r = evaluateQuery({ bars: b, query: { kind: 'prior_high_break', lookback: 2 }, scope: { fromIndex: 2, toIndex: 4 }, policy: STRICT, unit: 'USD' });
    expect(r.endpoints.map((e) => e.operands[0]?.value)).toEqual(['103', '103.0', '101']);
    // 102 > 101 → match at t=4
    expect(r.endpoints[2]!.status).toBe('match');
  });
});

describe('return rule after the range-lookup rewrite', { timeout: HEAVY_TIMEOUT_MS }, () => {
  it('matches the per-endpoint definition on a messy series', () => {
    const bars = messySeries(300, 5);
    const k = 7;
    const r = evaluateQuery({ bars, query: { kind: 'return', intervals: k, direction: 'up', thresholdPct: '0.5' }, scope: { fromIndex: 0, toIndex: bars.length - 1 }, policy: LOOSE_GAPS, unit: 'USD' });
    let matches = 0;
    for (const e of r.endpoints) {
      if (e.status === 'insufficient_data') continue;
      const B = parse(bars[e.endpointIndex - k]!.close);
      const C = parse(bars[e.endpointIndex]!.close);
      if (B === null || C === null) {
        expect(e.status).toBe('unavailable');
        continue;
      }
      // R > 0.5 ⇔ 100·(C−B) > 0.5·B (B > 0)
      const expected = C.minus(B).times(100).gt(B.times('0.5')) ? 'match' : 'no_match';
      if (expected === 'match') matches++;
      expect(e.status, `t=${e.endpointIndex}`).toBe(expected);
      expect(e.result!.value).toBe(new D(C.minus(B).times(100).toFixed()).div(B.toFixed()).toString());
    }
    expect(matches).toBeGreaterThan(10);
  });
});

describe('bollingerSeries (rolling Σx, Σx²) against a two-pass reference', { timeout: HEAVY_TIMEOUT_MS }, () => {
  it('mid is the correctly rounded mean; bands agree with a 120-digit reference to the 38th significant digit', () => {
    const rnd = lcg(99);
    const closes = Array.from({ length: 300 }, (_, i) => (i === 120 ? 'x' : (50 + rnd() * 100).toFixed(1 + (i % 6))));
    for (const [N, k] of [
      [2, '2'],
      [20, '2'],
      [21, '2.5'],
      [100, '0.1'],
    ] as const) {
      const got = bollingerSeries(closes, N, k);
      for (let i = 0; i < closes.length; i++) {
        const win = closes.slice(Math.max(0, i - N + 1), i + 1).map(parse);
        if (i < N - 1 || win.some((v) => v === null)) {
          expect(got[i], `N=${N} i=${i}`).toBeNull();
          continue;
        }
        let sum = new W(0);
        for (const v of win) sum = sum.plus(v!);
        const mean = sum.div(N);
        let sq = new W(0);
        for (const v of win) sq = sq.plus(v!.minus(mean).pow(2));
        const sd = sq.div(N).sqrt();
        const g = got[i]!;
        expect(g.mid).toBe(new D(sum.toFixed()).div(N).toString());
        const upper = mean.plus(sd.times(k));
        const lower = mean.minus(sd.times(k));
        const tol = upper.abs().times('1e-37');
        expect(new W(g.upper).minus(upper).abs().lte(tol), `upper N=${N} i=${i}`).toBe(true);
        expect(new W(g.lower).minus(lower).abs().lte(tol), `lower N=${N} i=${i}`).toBe(true);
      }
    }
  });

  it('smaSeries (rolling) equals fresh window sums', () => {
    const rnd = lcg(3);
    const closes = Array.from({ length: 200 }, (_, i) => (i % 41 === 7 ? '' : (rnd() * 1000).toFixed(i % 5)));
    const got = smaSeries(closes, 9);
    for (let i = 0; i < closes.length; i++) {
      const win = closes.slice(Math.max(0, i - 8), i + 1).map(parse);
      if (i < 8 || win.some((v) => v === null)) expect(got[i]).toBeNull();
      else {
        let sum = new W(0);
        for (const v of win) sum = sum.plus(v!);
        expect(got[i]).toBe(new D(sum.toFixed()).div(9).toString());
      }
    }
  });
});

describe('sqrtDecimal is the correctly rounded 40-digit root (same as decimal.js sqrt)', { timeout: HEAVY_TIMEOUT_MS }, () => {
  it('random values over many magnitudes and digit counts', () => {
    const rnd = lcg(42);
    for (let i = 0; i < 3000; i++) {
      const digits = 1 + Math.floor(rnd() * 45);
      let s = String(1 + Math.floor(rnd() * 9));
      for (let j = 1; j < digits; j++) s += String(Math.floor(rnd() * 10));
      const x = new D(`${s}e${Math.floor(rnd() * 120) - 60}`);
      expect(sqrtDecimal(x).toString(), x.toString()).toBe(x.sqrt().toString());
    }
  });

  it('perfect squares, half-way ties (half-even), zero and tiny/huge values', () => {
    // 41-digit exact roots ending in 5 are ties at 40 digits: …890|5 stays …890 (even), …889|5 → …890
    const r1 = 12345678901234567890123456789012345678905n;
    const r2 = 12345678901234567890123456789012345678895n;
    const even = '12345678901234567890123456789012345678900';
    expect(sqrtDecimal(new D((r1 * r1).toString())).toString()).toBe(even);
    expect(sqrtDecimal(new D((r2 * r2).toString())).toString()).toBe(even);
    // just above a tie rounds up
    expect(sqrtDecimal(new D((r1 * r1 + 1n).toString())).toString()).toBe('12345678901234567890123456789012345678910');
    // decimal.js agrees on all three
    expect(new D((r1 * r1).toString()).sqrt().toString()).toBe(even);
    expect(new D((r2 * r2).toString()).sqrt().toString()).toBe(even);
    expect(new D((r1 * r1 + 1n).toString()).sqrt().toString()).toBe('12345678901234567890123456789012345678910');
    for (const v of ['4', '2', '0.0001', '1e-50', '9e80', '6.25', '1234567.123456']) expect(sqrtDecimal(new D(v)).toString(), v).toBe(new D(v).sqrt().toString());
    expect(sqrtDecimal(new D(0)).toString()).toBe('0');
    expect(sqrtDecimal(new D(-1)).isNaN()).toBe(true);
  });
});
