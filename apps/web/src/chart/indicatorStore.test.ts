import { afterEach, describe, expect, it, vi } from 'vitest';

const KEY = 'trace.chart.indicators.v1';

function stubStorage(initial: Record<string, string>) {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  });
  return data;
}

async function freshStore() {
  vi.resetModules();
  return import('./indicatorStore.ts');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('indicator store persistence', () => {
  it('restores a saved set on load', async () => {
    stubStorage({
      [KEY]: JSON.stringify([
        { id: 'sma-50', kind: 'sma', period: 50, slot: 0 },
        { id: 'bbands-20-2', kind: 'bbands', period: 20, k: '2', slot: 2 },
        { id: 'rsi-14', kind: 'rsi', period: 14 },
      ]),
    });
    const { useIndicators } = await freshStore();
    expect(useIndicators.getState().items).toEqual([
      { id: 'sma-50', kind: 'sma', period: 50, slot: 0 },
      { id: 'bbands-20-2', kind: 'bbands', period: 20, k: '2', slot: 2 },
      { id: 'rsi-14', kind: 'rsi', period: 14 },
    ]);
  });

  it('drops invalid, duplicate and over-limit entries and repairs slot clashes', async () => {
    stubStorage({
      [KEY]: JSON.stringify([
        { kind: 'sma', period: 1 }, // period below the limit
        { kind: 'ema', period: 21, slot: 1 },
        { kind: 'ema', period: 21, slot: 0 }, // duplicate
        { kind: 'sma', period: 9, slot: 1 }, // slot already used: gets the first free one
        { kind: 'bbands', period: 20, k: '11' }, // width out of range
        { kind: 'rsi', period: 14 },
        { kind: 'rsi', period: 7 }, // second RSI pane
        { kind: 'macd', period: 12 }, // unknown kind
      ]),
    });
    const { useIndicators } = await freshStore();
    expect(useIndicators.getState().items).toEqual([
      { id: 'ema-21', kind: 'ema', period: 21, slot: 1 },
      { id: 'sma-9', kind: 'sma', period: 9, slot: 0 },
      { id: 'rsi-14', kind: 'rsi', period: 14 },
    ]);
  });

  it('saves changes and survives corrupt storage', async () => {
    const data = stubStorage({ [KEY]: '{not json' });
    const { useIndicators, addIndicator, removeIndicator } = await freshStore();
    expect(useIndicators.getState().items).toEqual([]);
    expect(addIndicator({ kind: 'ema', period: 21 })).toBeNull();
    expect(addIndicator({ kind: 'ema', period: 21 })).toBe('That indicator is already on the chart.');
    expect(JSON.parse(data.get(KEY)!)).toEqual([{ id: 'ema-21', kind: 'ema', period: 21, slot: 0 }]);
    removeIndicator('ema-21');
    expect(JSON.parse(data.get(KEY)!)).toEqual([]);
  });
});
