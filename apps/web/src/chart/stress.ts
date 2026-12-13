import type { InstrumentsResponse } from '@trace/contracts';

type Instruments = InstrumentsResponse['items'];

/** The synthetic stress-test series, when the server offers one (its symbol or name mentions "stress"). */
export function stressSeriesKey(instruments: Instruments): string | null {
  const item = instruments.find((i) => /stress/i.test(i.symbol) || /stress/i.test(i.name));
  return item?.seriesOptions[0]?.seriesKey ?? null;
}

export function isStressSeries(seriesKey: string | null, instruments: Instruments): boolean {
  if (!seriesKey) return false;
  return instruments.some((i) => (/stress/i.test(i.symbol) || /stress/i.test(i.name)) && i.seriesOptions.some((o) => o.seriesKey === seriesKey));
}

/** First series that is not the stress test: where "Stop stress test" goes when nothing earlier is remembered. */
export function firstNormalSeriesKey(instruments: Instruments): string | null {
  for (const i of instruments) {
    if (/stress/i.test(i.symbol) || /stress/i.test(i.name)) continue;
    const k = i.seriesOptions[0]?.seriesKey;
    if (k) return k;
  }
  return null;
}
