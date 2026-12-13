import type { Bar } from '@trace/contracts';

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Times are shown in UTC, matching the chart axis. */
export function fmtTime(iso: string, withDate = false): string {
  const d = new Date(iso);
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return withDate ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${time}` : time;
}

export function fmtClock(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** "12 Dec, 16:42 UTC". Returns null for anything that is not a parseable time. */
export function fmtDateTimeUtc(iso: string | null | undefined): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  return `${fmtTime(iso, true)} UTC`;
}

export function barTime(bar: Bar | undefined, withDate = false): string {
  if (!bar) return 'unknown time';
  return bar.time.kind === 'instant' ? fmtTime(bar.time.timestamp, withDate) : bar.time.date;
}

/** Short display of an exact decimal string; the exact value stays available alongside. */
export function shortDecimal(value: string, maxDecimals = 6): { text: string; rounded: boolean } {
  const [int, frac = ''] = value.split('.');
  if (frac.length <= maxDecimals) return { text: value, rounded: false };
  return { text: `${int}.${frac.slice(0, maxDecimals)}…`, rounded: true };
}

/**
 * Thousands separators for a decimal string without passing it through Number, so no digit is ever changed.
 * Anything that is not a plain decimal is returned unchanged.
 */
export function groupDigits(value: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(value);
  if (!m) return value;
  return `${m[1]}${m[2]!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${m[3] ?? ''}`;
}

export function ago(iso: string | null, now: number): string {
  if (!iso) return 'no updates yet';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 5) return 'just now';
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** First and last characters of an opaque identifier or hash, for compact display. */
export function shortId(value: string, head = 6, tail = 4): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${tail > 0 ? value.slice(-tail) : ''}`;
}

// ------------------------------------------------------------------ market display vocabulary

/** The interval switcher's fixed order. `names` are the provider interval ids each button accepts. */
export const INTERVALS = [
  { label: '1m', hotkey: '1', bars: '1-minute bars', names: ['1min'] },
  { label: '5m', hotkey: '2', bars: '5-minute bars', names: ['5min'] },
  { label: '15m', hotkey: '3', bars: '15-minute bars', names: ['15min'] },
  { label: '1h', hotkey: '4', bars: '1-hour bars', names: ['1h', '60min'] },
  { label: '1D', hotkey: '5', bars: 'Daily bars', names: ['1day', '1d'] },
] as const;
export type IntervalDef = (typeof INTERVALS)[number];

export function intervalDef(interval: string): IntervalDef | undefined {
  return INTERVALS.find((d) => (d.names as readonly string[]).includes(interval));
}

/** "1m" for "1min"; unknown provider intervals are shown as they are. */
export function intervalLabel(interval: string): string {
  return intervalDef(interval)?.label ?? interval;
}

export function providerLabel(provider: string): string {
  if (provider === 'twelve_data') return 'Twelve Data';
  if (provider === 'synthetic_fixture') return 'Synthetic';
  return provider;
}

export type AssetGroup = 'Crypto' | 'FX' | 'Stocks & ETFs' | 'Synthetic';
export const ASSET_GROUPS: readonly AssetGroup[] = ['Crypto', 'FX', 'Stocks & ETFs', 'Synthetic'];

const FIAT = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD', 'CAD', 'NZD', 'SEK', 'NOK', 'DKK', 'CNY', 'CNH', 'HKD', 'SGD', 'MXN', 'ZAR', 'TRY', 'INR', 'KRW', 'PLN', 'AED', 'SAR', 'BRL']);

/** Palette group of an instrument. Uses the provider's asset type when it is known, else the symbol's shape. */
export function assetGroup(i: { symbol: string; assetType: string; provider?: string }): AssetGroup {
  const type = i.assetType.toLowerCase();
  if (i.provider === 'synthetic_fixture' || type.includes('synthetic')) return 'Synthetic';
  if (type.includes('digital') || type.includes('crypto')) return 'Crypto';
  if (type.includes('physical') || type.includes('forex') || type === 'fx') return 'FX';
  if (type.includes('stock') || type.includes('etf') || type.includes('equity') || type.includes('fund')) return 'Stocks & ETFs';
  const [base, quote] = i.symbol.toUpperCase().split('/');
  if (base && quote) return FIAT.has(base) && FIAT.has(quote) ? 'FX' : 'Crypto';
  return 'Stocks & ETFs';
}
