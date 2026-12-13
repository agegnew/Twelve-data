import { bollingerSeries, emaSeries, rsiSeries, smaSeries, type BollingerPoint } from '@trace/engine';
import { describe, expect, it } from 'vitest';
import { computeRange, type ComputeSpec, type SeriesValues } from './indicatorCompute.ts';
import { IndicatorScheduler, type IndicatorResult } from './indicatorScheduler.ts';

const isWindowedSpec = (s: ComputeSpec) => s.kind === 'sma' || s.kind === 'bbands';

// Deterministic closes with two decimals, like a live crypto feed.
function makeCloses(n: number, seed = 7): string[] {
  const out: string[] = [];
  let p = 100_000;
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) % 2147483648;
    p += ((s / 2147483648) - 0.5) * 80;
    out.push(p.toFixed(2));
  }
  return out;
}

const SPECS: ComputeSpec[] = [
  { key: 'sma-20', kind: 'sma', period: 20 },
  { key: 'ema-21', kind: 'ema', period: 21 },
  { key: 'rsi-14', kind: 'rsi', period: 14 },
  { key: 'bbands-20-2', kind: 'bbands', period: 20, k: '2' },
];

function reference(spec: ComputeSpec, closes: string[]): Array<string | null | BollingerPoint> {
  switch (spec.kind) {
    case 'sma':
      return smaSeries(closes, spec.period);
    case 'ema':
      return emaSeries(closes, spec.period);
    case 'rsi':
      return rsiSeries(closes, spec.period);
    case 'bbands':
      return bollingerSeries(closes, spec.period, spec.k);
  }
}

/** Mirrors what the main thread does with worker results: write each piece into an index-aligned array. */
function apply(target: Map<string, Array<unknown>>, r: IndicatorResult) {
  const arr = target.get(r.key) ?? [];
  const values: readonly unknown[] = (r.data as SeriesValues).values;
  values.forEach((v, j) => (arr[r.from + j] = v));
  target.set(r.key, arr);
}

/**
 * The closes array with a counter of element reads: the work an indicator pass really does, measured rather than
 * taken from the scheduler's own report. (Engine reads of a slice taken from it are not counted: the slice itself
 * reads each element once, which is counted.)
 */
function counted(closes: string[]): { closes: string[]; reads: { n: number } } {
  const reads = { n: 0 };
  const proxy = new Proxy(closes, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) reads.n++;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { closes: proxy, reads };
}

function drain(s: IndicatorScheduler, target: Map<string, Array<unknown>>) {
  let rs: IndicatorResult[];
  let guard = 0;
  while ((rs = s.step()).length && guard++ < 10_000) for (const r of rs) apply(target, r);
}

// Decimal maths over thousands of bars: generous bounds so a loaded machine is slow, not failing. Nothing here waits on
// the clock; the scheduler's clock is injected where spacing is tested.
describe('chart indicator compute', { timeout: 60_000 }, () => {
  it('a windowed tail recompute equals the full engine pass', () => {
    const closes = makeCloses(600);
    for (const spec of SPECS.filter((s) => s.kind === 'sma' || s.kind === 'bbands')) {
      const full = reference(spec, closes);
      const tail = computeRange(spec, closes, 590).values;
      expect(tail).toEqual(full.slice(590));
      const mid = computeRange(spec, closes, 100, 300).values;
      expect(mid).toEqual(full.slice(100, 300));
    }
  });

  it('scheduler output after reset, ticks, appends and a prepend matches the engine exactly', () => {
    const all = makeCloses(1500, 11);
    const s = new IndicatorScheduler(undefined, () => 0);
    const got = new Map<string, Array<unknown>>();
    s.accept({ type: 'specs', specs: SPECS });
    let closes = all.slice(500, 1200);
    s.accept({ type: 'reset', epoch: 1, closes: [...closes] });
    drain(s, got);
    for (const spec of SPECS) expect(got.get(spec.key)).toEqual(reference(spec, closes));

    // A forming bar moves twice, then a new bar opens: only the tail is sent.
    closes[closes.length - 1] = '100123.45';
    s.accept({ type: 'tail', epoch: 1, from: closes.length - 1, closes: closes.slice(-1) });
    closes[closes.length - 1] = '99987.10';
    s.accept({ type: 'tail', epoch: 1, from: closes.length - 1, closes: closes.slice(-1) });
    closes = [...closes, '100001.00'];
    s.accept({ type: 'tail', epoch: 1, from: closes.length - 2, closes: closes.slice(-2) });
    drain(s, got);
    for (const spec of SPECS) expect(got.get(spec.key)).toEqual(reference(spec, closes));

    // Older history arrives: the main thread shifts what it holds by the prepended count.
    const older = all.slice(0, 500);
    closes = [...older, ...closes];
    for (const [k, arr] of got) got.set(k, [...new Array<unknown>(older.length), ...arr]);
    s.accept({ type: 'reset', epoch: 2, closes: [...closes], prepended: older.length });
    drain(s, got);
    for (const spec of SPECS) expect(got.get(spec.key)).toEqual(reference(spec, closes));
  });

  it('spaces live tails of recursive indicators but never delays their first pass', () => {
    let clock = 0;
    const s = new IndicatorScheduler(() => clock, () => 1000);
    s.accept({ type: 'specs', specs: [SPECS[1]!] });
    const closes = makeCloses(100);
    s.accept({ type: 'reset', epoch: 1, closes: [...closes] });
    expect(s.nextDueIn()).toBe(0);
    expect(s.step().map((r) => r.from)).toEqual([0]);
    s.accept({ type: 'tail', epoch: 1, from: 99, closes: ['100.00'] });
    clock = 400;
    expect(s.nextDueIn()).toBe(600);
    expect(s.step()).toEqual([]);
    clock = 1000;
    const [r, ...more] = s.step();
    expect(more).toEqual([]);
    expect(r?.from).toBe(99);
    expect(r?.data.values).toEqual(emaSeries([...closes.slice(0, 99), '100.00'], 21).slice(99));
    expect(s.nextDueIn()).toBeNull();
  });

  it('a steady stream of ticks cannot starve the history of any indicator', () => {
    const s = new IndicatorScheduler(undefined, () => 0);
    const specs = SPECS.filter((x) => x.kind === 'sma' || x.kind === 'bbands');
    s.accept({ type: 'specs', specs });
    const closes = makeCloses(1000, 5);
    s.accept({ type: 'reset', epoch: 1, closes: [...closes] });
    const got = new Map<string, Array<unknown>>();
    // One tick between every round of work, as under a stress feed; the last key must still be completed.
    for (let i = 0; i < 40; i++) {
      closes[999] = (100_000 + i).toFixed(2);
      s.accept({ type: 'tail', epoch: 1, from: 999, closes: [closes[999]!] });
      for (const r of s.step()) apply(got, r);
    }
    for (const spec of specs) expect(got.get(spec.key)).toEqual(reference(spec, closes));
  });

  it('a tail for a stale epoch is ignored until its reset arrives', () => {
    const s = new IndicatorScheduler();
    s.accept({ type: 'specs', specs: [SPECS[0]!] });
    s.accept({ type: 'reset', epoch: 3, closes: makeCloses(50) });
    s.accept({ type: 'tail', epoch: 2, from: 49, closes: ['1.00'] });
    const got = new Map<string, Array<unknown>>();
    drain(s, got);
    expect(got.get('sma-20')).toEqual(smaSeries(makeCloses(50), 20));
  });

  it('benchmark: 5,000-bar full recompute and live tail recompute', () => {
    const closes = makeCloses(5000, 3);
    const rows: string[] = [];
    for (const spec of SPECS) {
      const s = new IndicatorScheduler(undefined, () => 0);
      s.accept({ type: 'specs', specs: [spec] });
      const input = counted([...closes]);
      const t0 = performance.now();
      s.accept({ type: 'reset', epoch: 1, closes: input.closes });
      const got = new Map<string, Array<unknown>>();
      let steps = 0;
      let longest = 0;
      let rs: IndicatorResult[];
      while ((rs = s.step()).length) {
        for (const r of rs) {
          apply(got, r);
          longest = Math.max(longest, r.ms);
        }
        steps++;
      }
      const full = performance.now() - t0;
      const fullReads = input.reads.n;
      // Ten live ticks on the forming bar.
      const t1 = performance.now();
      let tailBars = 0;
      let tickReads = 0;
      for (let i = 0; i < 10; i++) {
        const before = input.reads.n;
        s.accept({ type: 'tail', epoch: 1, from: 4999, closes: [(100_000 + i).toFixed(2)] });
        while ((rs = s.step()).length) {
          for (const r of rs) {
            apply(got, r);
            tailBars = Math.max(tailBars, r.bars);
          }
        }
        tickReads = Math.max(tickReads, input.reads.n - before);
      }
      const tail = (performance.now() - t1) / 10;
      rows.push(`${spec.key.padEnd(12)} full ${full.toFixed(0).padStart(5)} ms in ${String(steps).padStart(2)} steps (longest ${longest.toFixed(0)} ms, ${fullReads} close reads) · tail ${tail.toFixed(2)} ms (${tickReads} close reads)${isWindowedSpec(spec) ? '' : ' (full engine pass; spaced live)'}`);
      // Timings are only reported: they depend on the machine and its load. What is asserted is the work, counted on
      // the closes themselves, which is what keeps a live tick cheap and a full pass linear.
      // - A windowed indicator's tick reads one window, never the whole history (loose bound: two windows).
      // - A recursive indicator's tick is one full pass: each close read about once, not once per output value.
      // - A full recompute is linear: chunking re-reads at most one window per chunk (loose bound: twice the bars).
      if (isWindowedSpec(spec)) {
        expect(tailBars).toBeLessThanOrEqual(spec.period);
        expect(tickReads).toBeGreaterThan(0);
        expect(tickReads).toBeLessThanOrEqual(2 * spec.period);
      } else {
        expect(tailBars).toBe(closes.length);
        expect(tickReads).toBeLessThanOrEqual(2 * closes.length);
      }
      expect(fullReads).toBeGreaterThanOrEqual(closes.length);
      expect(fullReads).toBeLessThanOrEqual(2 * closes.length);
      expect(got.get(spec.key)?.slice(-1)).toEqual(reference(spec, [...closes.slice(0, 4999), '100009.00']).slice(-1));
    }
    console.log(`indicator worker maths, 5,000 bars, this machine:\n${rows.join('\n')}`);
  }, 120_000);
});
