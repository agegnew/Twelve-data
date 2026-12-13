// Pure helpers for typing, stepping and dragging a hypothetical price. All arithmetic is decimal; a float only
// appears where the chart hands us a pointer coordinate, and it is turned into a string at a fixed precision.
import { D, parseDecimal } from '@trace/engine';
import { normalizeThreshold } from './ruleModel.ts';

/** A positive decimal string from typed text, or null. Accepts the same shapes as a threshold ("101", "101.5", ".5"). */
export function normalizePrice(text: string): string | null {
  const v = normalizeThreshold(text);
  if (v === null) return null;
  const d = parseDecimal(v);
  return d !== null && d.greaterThan(0) ? v : null;
}

/** Number of decimals a price string is quoted with ("101.20" → 2, "101200" → 0). */
export function decimalsOf(value: string): number {
  return value.split('.')[1]?.length ?? 0;
}

/**
 * A step about a thousandth of the price, as a power of ten, never finer than the quote's own decimals:
 * 100.00 → 0.1, 101200.12 → 100, 1.08532 → 0.001, 0.000123 → 0.000001.
 */
export function stepFor(reference: string): string {
  const d = parseDecimal(reference);
  const decimals = decimalsOf(reference);
  if (d === null || d.isZero()) return new D(10).pow(-Math.min(decimals, 12)).toString();
  const magnitude = Math.floor(Number(d.abs().log(10).toString()));
  const exponent = Math.max(magnitude - 3, -decimals, -12);
  return new D(10).pow(exponent).toString();
}

/** value ± step × multiple, shown with at least the reference's decimals. Null when the result would not be > 0. */
export function stepPrice(value: string, step: string, direction: 1 | -1, multiple = 1, minDecimals = 0): string | null {
  const v = parseDecimal(value);
  const s = parseDecimal(step);
  if (v === null || s === null) return null;
  const next = v.plus(s.times(direction * multiple));
  if (!next.greaterThan(0)) return null;
  const places = Math.max(minDecimals, decimalsOf(next.toString()), decimalsOf(step));
  return next.toFixed(places);
}

/** Converts a chart drag coordinate into an input string at the quote's precision. Null for non-positive prices. */
export function priceFromChart(price: number, decimals: number): string | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  return normalizePrice(price.toFixed(Math.min(Math.max(decimals, 0), 12)));
}
