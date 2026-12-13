import type { Bar } from '@trace/contracts';
import { D, parseDecimal } from '@trace/engine';
import { barTime } from '../format.ts';
import type { LegendIndicator } from './indicatorLayer.ts';

export interface LegendState {
  /** True while the pointer is over a bar; otherwise the legend follows the latest bar. */
  hovered: boolean;
  time: string;
  open: string;
  high: string;
  low: string;
  close: string;
  /** Candle direction, close against open. */
  direction: 'up' | 'down' | 'flat';
  /** Exact signed difference to the previous close; null without a previous close. */
  change: string | null;
  /** Percent change rounded to 2 places for display; null without a usable previous close. */
  changePct: string | null;
  provisional: boolean;
  indicators: LegendIndicator[];
}

/** Legend facts for bar i. Every comparison and difference is decimal; Number never decides what is shown. */
export function legendFor(bars: readonly Bar[], i: number, hovered: boolean, indicators: LegendIndicator[]): LegendState | null {
  const bar = bars[i];
  if (!bar) return null;
  const open = parseDecimal(bar.open);
  const close = parseDecimal(bar.close);
  const prev = i > 0 ? parseDecimal(bars[i - 1]!.close) : null;
  const direction = open && close ? (close.greaterThan(open) ? 'up' : close.lessThan(open) ? 'down' : 'flat') : 'flat';
  let change: string | null = null;
  let changePct: string | null = null;
  if (close && prev) {
    const diff = close.minus(prev);
    change = `${diff.greaterThan(0) ? '+' : ''}${diff.toString()}`;
    // A zero or negative previous close has no meaningful percentage: leave it out rather than show Infinity.
    if (prev.greaterThan(0)) {
      const pct = diff.times(100).div(prev);
      changePct = `${pct.greaterThan(0) ? '+' : ''}${pct.toFixed(2, D.ROUND_HALF_EVEN)}%`;
    }
  }
  return {
    hovered,
    time: bar.time.kind === 'instant' ? `${barTime(bar, true)} UTC` : barTime(bar),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    direction,
    change,
    changePct,
    provisional: bar.quality.reconciliation !== 'provider_reconciled',
    indicators,
  };
}

/** Display form of an engine decimal: exact when short, otherwise cut with an ellipsis (never silently rounded). */
export function displayDecimal(value: string, maxDecimals: number): string {
  const [int, frac = ''] = value.split('.');
  if (frac.length <= maxDecimals) return value;
  return maxDecimals === 0 ? `${int}…` : `${int}.${frac.slice(0, maxDecimals)}…`;
}

/** Number of decimals the instrument quotes, from recent closes (0–8). */
export function quoteDecimals(bars: readonly Bar[]): number {
  let max = 0;
  for (let i = Math.max(0, bars.length - 200); i < bars.length; i++) {
    const frac = bars[i]!.close.split('.')[1];
    if (frac && frac.length > max) max = frac.length;
  }
  return Math.min(8, max);
}
