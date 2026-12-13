import type { Bar } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { extractActions, normalizeInterval } from '../src/ai/chartActions.ts';
import { levelFacts } from '../src/ai/chartDraw.ts';

const bar = (i: number, h: string, l: string, c: string): Bar =>
  ({ id: `b${i}`, time: { kind: 'instant', timestamp: new Date(Date.UTC(2026, 11, 12, 10, i)).toISOString().replace('.000Z', 'Z') }, endAt: null, open: c, high: h, low: l, close: c, volume: null, origin: 'provider_history', quality: {} }) as unknown as Bar;

// Same hand-built series as chartDraw.test.ts: swing high 110 at b6, swing low 90 at b14, last close 100.
const highs = ['101', '102', '103', '104', '105', '106', '110', '106', '105', '104', '103', '102', '101', '100', '99', '100', '101', '101', '101', '101', '101', '100'];
const bars = highs.map((h, i) => bar(i, h, i === 14 ? '90' : String(Number(h) - 2), i === highs.length - 1 ? '100' : String(Number(h) - 1)));
const ctx = (message = '') => ({ ledger: levelFacts('snp_a1', bars, 'USD'), bars, index: new Map(bars.map((b, i) => [b.id, i])), message });

describe('chart actions', () => {
  it('reads series switches with timeframe aliases and strips the lines from the text', () => {
    const r = extractActions('Switching you to Ethereum hourly.\n@show eth/usd 1h', ctx());
    expect(r.text).toBe('Switching you to Ethereum hourly.');
    expect(r.actions).toEqual([{ kind: 'series', symbol: 'ETH/USD', interval: '1h' }]);
    expect(extractActions('@show 15m', ctx()).actions).toEqual([{ kind: 'series', symbol: null, interval: '15min' }]);
    expect(extractActions('@interval daily', ctx()).actions).toEqual([{ kind: 'series', symbol: null, interval: '1day' }]);
    expect(normalizeInterval('1D')).toBe('1day');
    expect(normalizeInterval('2h')).toBeNull();
  });

  it('keeps one series switch and at most four actions', () => {
    const r = extractActions('Ok.\n@show BTC/USD\n@show AAPL\n@zoom all\n@scan\n@echoes\n@indicator add rsi\n@zoom latest', ctx());
    expect(r.actions.map((a) => a.kind)).toEqual(['series', 'zoom', 'scan', 'echoes']);
  });

  it('reads indicators, zoom, scans and echoes, and drops malformed lines', () => {
    const r = extractActions(
      'Done.\n@indicator add sma 50\n@indicator remove rsi\n@indicator add bb 20 2.5\n@indicator add sma 9999\n@zoom last-120\n@zoom b6\n@zoom nowhere\n@scan down 50\n@scan sideways\n@echoes 30 20\n@echoes 5',
      ctx(),
    );
    expect(r.text).toBe('Done.');
    expect(r.actions).toEqual([
      { kind: 'indicator', op: 'add', indicator: 'sma', period: 50, k: null },
      { kind: 'indicator', op: 'remove', indicator: 'rsi', period: null, k: null },
      { kind: 'indicator', op: 'add', indicator: 'bbands', period: 20, k: '2.5' },
      { kind: 'zoom', to: 'bars', bars: 120, barId: null },
    ]);
    const more = extractActions('@zoom b6\n@scan down 50\n@echoes 30 20\n@zoom all', ctx()).actions;
    expect(more).toEqual([
      { kind: 'zoom', to: 'bar', bars: null, barId: 'b6' },
      { kind: 'scan', period: 50, direction: 'down' },
      { kind: 'echoes', window: 30, horizon: 20 },
      { kind: 'zoom', to: 'all', bars: null, barId: null },
    ]);
    expect(extractActions('@echoes 5', ctx()).actions).toEqual([]);
    expect(extractActions('@scan sideways', ctx()).actions).toEqual([]);
  });

  it('sets alerts only at verifiable prices (fact, observed, or asked for)', () => {
    const r = extractActions('@alert {{fact:resistance1}} Swing high\n@alert 123.45 Made up\n@alert 95 Asked\n@alert 90 Base', ctx('alert me at 95'));
    expect(r.actions).toEqual([
      { kind: 'alert', price: '110', label: 'Swing high' },
      { kind: 'alert', price: '95', label: 'Asked' },
      { kind: 'alert', price: '90', label: 'Base' },
    ]);
  });

  it('leaves answers without action lines untouched', () => {
    const a = 'Price is near {{fact:resistance1}}.\nEmail me @ noon';
    expect(extractActions(a, ctx())).toEqual({ text: a, actions: [] });
  });
});
