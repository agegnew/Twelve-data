import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Bar, Policy } from '@trace/contracts';
import { contentHashInput, evaluateSmaCross, queryHashInput, smaSeries } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const examples = resolve(here, '../../../trace-documentation/trace-documentation/examples');
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

const STRICT: Policy = { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' };

/** Hand-made contiguous one-minute bars from close strings. */
function bars(closes: string[], opts: { startMs?: number } = {}): Bar[] {
  const start = opts.startMs ?? Date.UTC(2026, 0, 1);
  return closes.map((close, i) => ({
    id: `b${String(i + 1).padStart(3, '0')}`,
    time: { kind: 'instant', timestamp: new Date(start + i * 60_000).toISOString().replace('.000', '') },
    endAt: new Date(start + (i + 1) * 60_000).toISOString().replace('.000', ''),
    open: close,
    high: close,
    low: close,
    close,
    volume: null,
    volumeMeaning: 'unavailable',
    origin: 'provider_history',
    quality: { phase: 'interval_ended', observedCoverage: 'unknown', reconciliation: 'provider_reconciled', reasons: [] },
  }));
}

function last(closes: string[], period: number, direction: 'up' | 'down' = 'up', policy: Policy = STRICT, mutate?: (b: Bar[]) => Bar[]) {
  let b = bars(closes);
  if (mutate) b = mutate(b);
  const r = evaluateSmaCross({ bars: b, query: { kind: 'sma_cross', period, direction }, scope: { fromIndex: b.length - 1, toIndex: b.length - 1 }, policy, unit: 'USD' });
  return { r, e: r.endpoints[0]! };
}

describe('SMA crossing — independent hand-calculated fixtures (TEST_PLAN §2)', () => {
  it('SMA3 upward crossing: closes 3,2,1,4', () => {
    // previous close 1 <= previous SMA (3+2+1)/3 = 2; current close 4 > current SMA (2+1+4)/3 = 7/3
    const { r, e } = last(['3', '2', '1', '4'], 3);
    expect(e.status).toBe('match');
    expect(r.status).toBe('complete');
    const op = Object.fromEntries(e.operands.map((o) => [o.name, o.value]));
    expect(op.previousClose).toBe('1');
    expect(op.previousSma).toBe('2');
    expect(op.currentClose).toBe('4');
    expect(op.currentSma).toBe('2.333333333333333333333333333333333333333');
    expect(e.inputBarIds).toEqual(['b001', 'b002', 'b003', 'b004']);
  });

  it('SMA20 example from the contract pack: 19×100.00, 99.00, 102.00', () => {
    const closes = [...Array(19).fill('100.00'), '99.00', '102.00'];
    const { e } = last(closes, 20);
    expect(e.status).toBe('match');
    expect(e.operands).toEqual([
      { name: 'previousClose', value: '99.00', unit: 'USD' },
      { name: 'previousSma', value: '99.95', unit: 'USD' },
      { name: 'currentClose', value: '102.00', unit: 'USD' },
      { name: 'currentSma', value: '100.05', unit: 'USD' },
    ]);
    expect(e.inputBarIds).toHaveLength(21);
  });

  it('strict inequality: current close equal to its SMA is not a crossing', () => {
    // N=2, closes 1,1,1: previous 1 <= 1 holds, current 1 > 1 is false
    expect(last(['1', '1', '1'], 2).e.status).toBe('no_match');
  });

  it('previous close equal to previous SMA still allows an up crossing (<=)', () => {
    // N=2, closes 1,1,3: prev close 1 <= prev SMA 1; current 3 > (1+3)/2 = 2
    expect(last(['1', '1', '3'], 2).e.status).toBe('match');
  });

  it('already above the average is not a new upward crossing', () => {
    // N=2, closes 1,3,4: prev close 3 > prev SMA 2, so no crossing even though 4 > 3.5
    expect(last(['1', '3', '4'], 2).e.status).toBe('no_match');
  });

  it('downward crossing: closes 1,2,3,0 with N=3', () => {
    // prev close 3 >= prev SMA 2; current close 0 < (2+3+0)/3 = 5/3
    expect(last(['1', '2', '3', '0'], 3, 'down').e.status).toBe('match');
    expect(last(['1', '2', '3', '0'], 3, 'up').e.status).toBe('no_match');
  });

  it('decimal precision decides tiny differences that binary floating point would blur', () => {
    // N=2: prev window 0.1,0.2 -> SMA 0.15; prev close 0.2 > 0.15 so not up-cross; tests exact arithmetic path
    const { e } = last(['0.1', '0.2', '0.3'], 2);
    expect(e.status).toBe('no_match');
    expect(e.operands.find((o) => o.name === 'currentSma')!.value).toBe('0.25');
  });

  it('needs N+1 closes: warm-up shortfall is insufficient_data, never no_match', () => {
    const closes = Array(20).fill('100');
    const { r, e } = last(closes, 20);
    expect(e.status).toBe('insufficient_data');
    expect(e.reasons).toContain('INSUFFICIENT_WARMUP');
    expect(r.status).toBe('insufficient_data');
  });

  it('provisional input is excluded under the default policy and allowed only by opt-in', () => {
    const provisional = (b: Bar[]) => {
      const copy = [...b];
      copy[copy.length - 1] = { ...copy[copy.length - 1]!, quality: { phase: 'forming', observedCoverage: 'partial', reconciliation: 'pending', reasons: [] } };
      return copy;
    };
    const strict = last(['3', '2', '1', '4'], 3, 'up', STRICT, provisional);
    expect(strict.e.status).toBe('insufficient_data');
    expect(strict.e.reasons).toContain('INPUT_NOT_RECONCILED');
    const opt = last(['3', '2', '1', '4'], 3, 'up', { barPolicy: 'allow_provisional', gapPolicy: 'require_covered_window' }, provisional);
    expect(opt.e.status).toBe('match');
    expect(opt.r.reasons).toContain('PROVISIONAL_INPUTS_ALLOWED');
  });

  it('a missing interval between Trace-built (stream_aggregate) bars fails the covered-window policy but not available_bars', () => {
    // Live bars Trace aggregated from ticks (origin stream_aggregate, not yet reconciled), so allow_provisional is
    // needed for them to be eligible at all. Shifting the last bar one minute later leaves a missing interval before
    // it; with a stream bar on either side the pair must be exactly contiguous.
    const streamGap = (b: Bar[]) => {
      const copy = b.map((bar) => ({ ...bar, origin: 'stream_aggregate' as const, quality: { phase: 'interval_ended' as const, observedCoverage: 'continuous_connection' as const, reconciliation: 'pending' as const, reasons: [] } }));
      const lastBar = copy[copy.length - 1]!;
      const t = Date.parse((lastBar.time as { timestamp: string }).timestamp) + 60_000;
      copy[copy.length - 1] = { ...lastBar, time: { kind: 'instant', timestamp: new Date(t).toISOString() }, endAt: new Date(t + 60_000).toISOString() };
      return copy;
    };
    const strict = last(['3', '2', '1', '4'], 3, 'up', { barPolicy: 'allow_provisional', gapPolicy: 'require_covered_window' }, streamGap);
    expect(strict.e.status).toBe('insufficient_data');
    expect(strict.e.reasons).toEqual(['WINDOW_NOT_COVERED']);
    const loose = last(['3', '2', '1', '4'], 3, 'up', { barPolicy: 'allow_provisional', gapPolicy: 'available_bars' }, streamGap);
    expect(loose.e.status).toBe('match');
  });

  it('the same skipped interval between provider bars is a provider-declared closure and stays covered', () => {
    // provider_history bars: the provider's own sequence declares coverage, so a skipped interval (a market closure
    // it did not report) does not void the window. Same hand values as the first fixture: 1 <= 2 and 4 > 7/3.
    const gap = (b: Bar[]) => {
      const copy = [...b];
      const lastBar = copy[copy.length - 1]!;
      const t = Date.parse((lastBar.time as { timestamp: string }).timestamp) + 60_000;
      copy[copy.length - 1] = { ...lastBar, time: { kind: 'instant', timestamp: new Date(t).toISOString() }, endAt: new Date(t + 60_000).toISOString() };
      return copy;
    };
    const strict = last(['3', '2', '1', '4'], 3, 'up', STRICT, gap);
    expect(strict.e.status).toBe('match');
    expect(strict.r.reasons).toEqual([]);
  });

  it('partial collection: some endpoints evaluated, some lacking warm-up', () => {
    const b = bars(['3', '2', '1', '4']);
    const r = evaluateSmaCross({ bars: b, query: { kind: 'sma_cross', period: 3, direction: 'up' }, scope: { fromIndex: 0, toIndex: 3 }, policy: STRICT, unit: 'USD' });
    expect(r.status).toBe('partial');
    expect(r.summary).toEqual({ endpoints: 4, evaluated: 1, matches: 1, noMatch: 0, insufficient: 3, unavailable: 0 });
  });

  it('empty scope is insufficient data, not success', () => {
    const b = bars(['1', '2']);
    const r = evaluateSmaCross({ bars: b, query: { kind: 'sma_cross', period: 2, direction: 'up' }, scope: { fromIndex: 2, toIndex: 1 }, policy: STRICT, unit: 'USD' });
    expect(r.status).toBe('insufficient_data');
    expect(r.reasons).toContain('EMPTY_SCOPE');
  });

  it('identical inputs give identical facts', () => {
    const a = last(['3', '2', '1', '4'], 3).r;
    const b = last(['3', '2', '1', '4'], 3).r;
    expect(a).toEqual(b);
  });
});

describe('smaSeries', () => {
  it('matches hand values and leaves warm-up null', () => {
    expect(smaSeries(['3', '2', '1', '4'], 3)).toEqual([null, null, '2', '2.333333333333333333333333333333333333333']);
  });
  it('an invalid price makes the windows that contain it null', () => {
    expect(smaSeries(['1', 'x', '3', '5', '7'], 2)).toEqual([null, null, null, '4', '6']);
  });
});

describe('content and query identity reproduce the contract examples', () => {
  it('snapshot contentHash', () => {
    const res = JSON.parse(readFileSync(resolve(examples, 'response-snapshot.json'), 'utf8'));
    expect(sha256(contentHashInput(res.snapshot, res.bars))).toBe(res.snapshot.contentHash);
  });

  it('query hash', () => {
    const req = JSON.parse(readFileSync(resolve(examples, 'request-query.json'), 'utf8'));
    const res = JSON.parse(readFileSync(resolve(examples, 'response-query.json'), 'utf8'));
    const { kind, query, scope, barPolicy, gapPolicy, limit } = req;
    const h = sha256(
      queryHashInput({
        engineVersion: res.engineVersion,
        primarySnapshotId: res.snapshotId,
        inputSnapshotIds: [res.snapshotId],
        operation: { kind, query, scope, barPolicy, gapPolicy, limit },
      }),
    );
    expect(h).toBe(res.queryHash);
  });

  it('engine reproduces the example evidence operands from the example snapshot', () => {
    const res = JSON.parse(readFileSync(resolve(examples, 'response-snapshot.json'), 'utf8'));
    const r = evaluateSmaCross({ bars: res.bars, query: { kind: 'sma_cross', period: 20, direction: 'up' }, scope: { fromIndex: 20, toIndex: 20 }, policy: STRICT, unit: 'USD' });
    const expected = JSON.parse(readFileSync(resolve(examples, 'response-query.json'), 'utf8')).evidence[0];
    expect(r.endpoints[0]!.status).toBe(expected.status);
    expect(r.endpoints[0]!.operands).toEqual(expected.operands);
    expect(r.endpoints[0]!.inputBarIds).toEqual(expected.inputBarIds);
    expect(r.endpoints[0]!.formulaId).toBe(expected.formulaId);
  });
});
