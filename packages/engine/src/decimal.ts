import DecimalBase from 'decimal.js';

// One configured decimal context for every calculation. Prices arrive as
// base-10 strings and stay decimal; Number is used only for chart coordinates.
export const D = DecimalBase.clone({
  precision: 40,
  rounding: DecimalBase.ROUND_HALF_EVEN,
  toExpNeg: -60,
  toExpPos: 60,
});
export type Dec = InstanceType<typeof D>;

const DECIMAL_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** Parses a wire decimal string. Returns null for anything that is not a plain finite decimal. */
export function parseDecimal(value: string | null | undefined): Dec | null {
  if (typeof value !== 'string' || !DECIMAL_RE.test(value)) return null;
  const d = new D(value);
  return d.isFinite() ? d : null;
}

/** Plain (never exponential) decimal string with trailing zeros of the computation kept as decimal.js produces them. */
export function toDecimalString(d: Dec): string {
  return d.toString();
}

/** floor(√n) for n >= 0 by Newton's method from a power-of-two start at or above the root (monotone descent). */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/**
 * √x rounded to D's precision (40 significant digits) with D's rounding (half-even): the same correctly rounded
 * result as x.sqrt(), computed with one BigInt integer square root instead of decimal.js's iterative division,
 * which is about 30× slower and dominated Bollinger bands. Negative input gives NaN, as x.sqrt() does.
 */
export function sqrtDecimal(x: Dec): Dec {
  if (x.isNaN() || x.isNegative()) return new D(Number.NaN);
  if (x.isZero() || !x.isFinite()) return new D(x);
  const P = D.precision;
  // x = C·10^q with C an integer holding every significant digit of x.
  const [mant, expPart] = x.toExponential().split('e') as [string, string];
  const coeff = mant.replace('.', '');
  const q = Number(expPart) - (coeff.length - 1);
  // Scale by 10^(2s) so that N = C·10^(q+2s) is an integer whose root has at least P+2 digits.
  const s = Math.max(Math.ceil((2 * (P + 2) - coeff.length - q) / 2), Math.ceil(-q / 2));
  const N = BigInt(coeff) * 10n ** BigInt(q + 2 * s);
  const r = isqrt(N);
  const exact = r * r === N;
  const digits = r.toString();
  const keep = digits.slice(0, P);
  const rest = digits.slice(P);
  const half = '5' + '0'.repeat(Math.max(0, rest.length - 1));
  let up: boolean;
  if (rest.length === 0) up = false;
  else if (rest > half) up = true;
  else if (rest < half) up = false;
  // rest is exactly one half of the last kept unit: a tie only if the root is exact, otherwise the root is above it.
  else up = exact ? Number(keep[keep.length - 1]) % 2 === 1 : true;
  const kept = up ? BigInt(keep) + 1n : BigInt(keep);
  return new D(`${kept}e${rest.length - s}`);
}

export type DecimalContext = typeof D;
const wideContexts = new Map<number, DecimalContext>();

/**
 * A decimal context in which running sums over the given values never round, so a rolling window sum
 * (add the newest value, subtract the oldest) is always exactly the sum taken afresh.
 *
 * power 1: any sum of up to `terms` values, and any one value times an integer up to `terms`, is exact.
 * power 2: additionally squares, sums of up to `terms` squares, that sum times an integer up to `terms`, and the
 *          square of a sum of up to `terms` values are exact (Bollinger's N·Σx² − (Σx)²).
 *
 * Bound: with every |v| < 10^(maxE+1) and at most maxDp decimals, a sum of `terms` values has its most significant
 * digit at or below 10^(maxE + digits(terms)) and its least at or above 10^(−maxDp), so it needs at most
 * maxE + digits(terms) + maxDp + 1 significant digits; squaring doubles that. For real prices this is far below 40,
 * so the context is D itself; only pathological inputs (very long decimals) get a wider one. Reported values are
 * still produced at D's 40 digits.
 */
export function exactContext(values: Iterable<Dec | null | undefined>, terms: number, power: 1 | 2 = 1): DecimalContext {
  let maxE = Number.NEGATIVE_INFINITY;
  let maxDp = 0;
  for (const v of values) {
    if (v === null || v === undefined || v.isZero()) continue;
    if (v.e > maxE) maxE = v.e;
    const dp = v.decimalPlaces();
    if (dp > maxDp) maxDp = dp;
  }
  if (maxE === Number.NEGATIVE_INFINITY) return D;
  const digits = String(Math.max(1, Math.ceil(terms))).length;
  const needed = power * Math.max(1, maxE + digits + maxDp + 1);
  if (needed <= D.precision) return D;
  let ctx = wideContexts.get(needed);
  if (!ctx) {
    ctx = D.clone({ precision: needed });
    wideContexts.set(needed, ctx);
  }
  return ctx;
}
