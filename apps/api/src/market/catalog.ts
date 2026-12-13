import type { SeriesIdentity } from '@trace/contracts';

/**
 * What Trace knows about curated symbols before the provider answers: display name, Twelve Data's instrument type
 * (normalized the way meta.type is) and the exchange time zone used for daily session dates. The provider's meta
 * block overrides these once history loads. Symbols missing here still work; they start as 'unknown'/UTC.
 */
export interface CuratedHint {
  name: string;
  assetType: 'digital_currency' | 'physical_currency' | 'common_stock' | 'etf';
  timeZone: string;
}

const HINTS: Record<string, CuratedHint> = {
  'BTC/USD': { name: 'Bitcoin / US Dollar', assetType: 'digital_currency', timeZone: 'UTC' },
  'ETH/USD': { name: 'Ethereum / US Dollar', assetType: 'digital_currency', timeZone: 'UTC' },
  'EUR/USD': { name: 'Euro / US Dollar', assetType: 'physical_currency', timeZone: 'UTC' },
  'GBP/USD': { name: 'British Pound / US Dollar', assetType: 'physical_currency', timeZone: 'UTC' },
  AAPL: { name: 'Apple Inc', assetType: 'common_stock', timeZone: 'America/New_York' },
  MSFT: { name: 'Microsoft Corporation', assetType: 'common_stock', timeZone: 'America/New_York' },
  SPY: { name: 'SPDR S&P 500 ETF Trust', assetType: 'etf', timeZone: 'America/New_York' },
};

export function curatedHint(symbol: string): CuratedHint | undefined {
  return HINTS[symbol.toUpperCase()];
}

export const STRESS_IDENTITY: SeriesIdentity = {
  seriesKey: 'ser_synthetic_stress_1min',
  provider: 'synthetic_fixture',
  symbol: 'DEMO-STRESS/USD',
  venue: null,
  assetType: 'synthetic',
  currency: 'USD',
  exchangeTimezone: 'UTC',
  interval: '1min',
  sessionPolicy: 'always_open',
  adjustment: 'none',
  priceBasis: 'synthetic_ohlc',
};
export const STRESS_NAME = 'Stress test · synthetic ticks';
export const FIXTURE_NAME = 'Synthetic demo series (not market data)';

/** The stress series exists only to measure the pipeline; it never reaches snapshots or agents. */
export function isStressSeriesKey(seriesKey: string): boolean {
  return seriesKey === STRESS_IDENTITY.seriesKey;
}
