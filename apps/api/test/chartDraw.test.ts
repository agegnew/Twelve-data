import type { Bar } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { extractDrawings, levelFacts } from '../src/ai/chartDraw.ts';

const bar = (i: number, h: string, l: string, c: string): Bar =>
  ({ id: `b${i}`, time: { kind: 'instant', timestamp: new Date(Date.UTC(2026, 11, 12, 10, i)).toISOString().replace('.000Z', 'Z') }, endAt: null, open: c, high: h, low: l, close: c, volume: null, origin: 'provider_history', quality: {} }) as unknown as Bar;

// Hand-built: a swing high of 110 at bar 6 and a swing low of 90 at bar 14, last close 100.
const highs = ['101', '102', '103', '104', '105', '106', '110', '106', '105', '104', '103', '102', '101', '100', '99', '100', '101', '101', '101', '101', '101', '100'];
const bars = highs.map((h, i) => bar(i, h, i === 14 ? '90' : String(Number(h) - 2), i === highs.length - 1 ? '100' : String(Number(h) - 1)));

describe('price levels and drawings', () => {
  it('finds the nearest swing high above and swing low below the last close, with exact gaps', () => {
    const f = levelFacts('snp_t1', bars, 'USD');
    const get = (id: string) => f.find((x) => x.id === id)?.value;
    expect(get('resistance1')).toBe('110');
    expect(get('resistance1Gap')).toBe('10');
    expect(get('resistance1GapPct')).toBe('10');
    expect(get('support1')).toBe('90');
    expect(get('support1Gap')).toBe('-10');
    expect(f.find((x) => x.id === 'resistance1')?.barIds).toEqual(['b6']);
  });

  it('keeps only drawings with observed, fact or question prices and strips them from the text', () => {
    const ledger = levelFacts('snp_t1', bars, 'USD');
    const index = new Map(bars.map((b, i) => [b.id, i]));
    const answer = 'Resistance sits at {{fact:resistance1}}.\n@line {{fact:resistance1}} resistance Swing high\n@line 123.45 level Made up\n@zone 90 101 support Base\n@trend b14 90 b6 110 Range\n@line 95 level Asked';
    const r = extractDrawings(answer, { ledger, bars, index, message: 'draw a line at 95' });
    expect(r.text).toBe('Resistance sits at {{fact:resistance1}}.');
    expect(r.drawings).toEqual([
      { kind: 'line', price: '110', tone: 'resistance', label: 'Swing high' },
      { kind: 'zone', from: '90', to: '101', tone: 'support', label: 'Base' },
      { kind: 'trend', fromBarId: 'b14', fromPrice: '90', toBarId: 'b6', toPrice: '110', label: 'Range' },
      { kind: 'line', price: '95', tone: 'level', label: 'Asked' },
    ]);
  });

  it('draws circles, boxes, arrows, highlights and notes on candles referenced by id, last-N or UTC time', () => {
    const index = new Map(bars.map((b, i) => [b.id, i]));
    const answer = 'Here.\n@circle last-15 bear The spike\n@box b13 b15 support Base\n@arrow 10:14 up Bounce\n@highlight last - 2 last Latest\n@text b6 high Top\n@circle nowhere Missing';
    const r = extractDrawings(answer, { ledger: [], bars, index, message: '' });
    expect(r.text).toBe('Here.');
    expect(r.drawings).toEqual([
      { kind: 'circle', barId: 'b6', price: null, tone: 'bear', label: 'The spike' },
      { kind: 'box', fromBarId: 'b13', toBarId: 'b15', low: '90', high: '100', tone: 'support', label: 'Base' },
      { kind: 'arrow', barId: 'b14', price: '90', direction: 'up', tone: 'bull', label: 'Bounce' },
      { kind: 'highlight', fromBarId: 'b19', toBarId: 'b21', tone: 'note', label: 'Latest' },
      { kind: 'text', barId: 'b6', price: '110', tone: 'note', label: 'Top' },
    ]);
  });

  it('reads @clear as a request to wipe the chart before drawing', () => {
    const index = new Map(bars.map((b, i) => [b.id, i]));
    const r = extractDrawings('Fresh start.\n@clear\n@line 110 resistance Top', { ledger: [], bars, index, message: '' });
    expect(r.text).toBe('Fresh start.');
    expect(r.clear).toBe(true);
    expect(r.drawings).toEqual([{ kind: 'line', price: '110', tone: 'resistance', label: 'Top' }]);
    expect(extractDrawings('No drawing here.', { ledger: [], bars, index, message: '' }).clear).toBe(false);
  });

  it('circles a range of candles and draws projection paths into future candles', () => {
    const index = new Map(bars.map((b, i) => [b.id, i]));
    const last = bars[bars.length - 1]!.id;
    const r = extractDrawings('Watch this.\n@circle b13 b15 support Base\n@circle b6 90 110 Spike area\n@path last close last+5 110 last+10 90 Likely path\n@trend last 100 last+4 110 Up', { ledger: [], bars, index, message: '' });
    expect(r.drawings).toEqual([
      { kind: 'circle', barId: 'b13', toBarId: 'b15', price: null, tone: 'support', label: 'Base' },
      { kind: 'circle', barId: 'b6', price: null, low: '90', high: '110', tone: 'note', label: 'Spike area' },
      { kind: 'path', points: [{ barId: last, price: bars[bars.length - 1]!.close }, { barId: `${last}+5`, price: '110' }, { barId: `${last}+10`, price: '90' }], tone: 'level', label: 'Likely path' },
      { kind: 'trend', fromBarId: last, fromPrice: '100', toBarId: `${last}+4`, toPrice: '110', label: 'Up' },
    ]);
  });
});
