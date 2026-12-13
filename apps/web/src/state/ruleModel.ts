// Pure rule-draft model shared by the rule strip, the workspace and the live watch. No DOM, no React, no store:
// unit tests import it directly.
import type { Indicator, Query } from '@trace/contracts';

export type RuleFamily = Query['kind'];
export type ScopeChoice = 'visible' | 'loaded';

/**
 * Everything the rule strip can edit. Each family keeps its own fields so switching families never loses a value.
 * `period` is also the period of the average line on the chart; other families leave it untouched.
 */
export interface RuleDraft {
  family: RuleFamily;
  period: number;
  direction: 'up' | 'down';
  intervals: number;
  /** Nonnegative decimal string, exactly as validated; never parsed to a float. */
  thresholdPct: string;
  lookback: number;
  scope: ScopeChoice;
}

export const DEFAULT_DRAFT: RuleDraft = {
  family: 'sma_cross',
  period: 20,
  direction: 'up',
  intervals: 5,
  thresholdPct: '1',
  lookback: 20,
  scope: 'loaded',
};

export const FAMILY_LABEL: Record<RuleFamily, string> = {
  sma_cross: 'Crosses its average',
  return: 'Moves by more than',
  prior_high_break: 'Breaks the prior high',
};

/** Integer bounds per field, mirroring the contract schemas. */
export const LIMITS = {
  period: { min: 2, max: 500 },
  intervals: { min: 1, max: 500 },
  lookback: { min: 1, max: 500 },
} as const;

export function parseWholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= min && n <= max ? n : null;
}

const NONNEG_DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/**
 * Normalises typed threshold text into the contract's NonnegativeDecimalStr, or null when it is not one.
 * Accepts "2.5", "02.5" (leading zeros dropped) and ".5" (becomes "0.5"); rejects signs, exponents and "5.".
 * Pure string work: the value is never routed through a float.
 */
export function normalizeThreshold(text: string): string | null {
  let t = text.trim();
  if (t.startsWith('.')) t = `0${t}`;
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const [intPart = '', frac] = t.split('.');
  const int = intPart.replace(/^0+(?=\d)/, '');
  const out = frac === undefined ? int : `${int}.${frac}`;
  return out.length <= 64 && NONNEG_DECIMAL.test(out) ? out : null;
}

export function draftQuery(d: RuleDraft): Query {
  switch (d.family) {
    case 'sma_cross':
      return { kind: 'sma_cross', period: d.period, direction: d.direction };
    case 'return':
      return { kind: 'return', intervals: d.intervals, direction: d.direction, thresholdPct: d.thresholdPct };
    case 'prior_high_break':
      return { kind: 'prior_high_break', lookback: d.lookback };
  }
}

/** The draft with this query's family and fields applied; other families' fields are kept. */
export function draftWithQuery(d: RuleDraft, q: Query): RuleDraft {
  switch (q.kind) {
    case 'sma_cross':
      return { ...d, family: q.kind, period: q.period, direction: q.direction };
    case 'return':
      return { ...d, family: q.kind, intervals: q.intervals, direction: q.direction, thresholdPct: q.thresholdPct };
    case 'prior_high_break':
      return { ...d, family: q.kind, lookback: q.lookback };
  }
}

/** Bars needed before an endpoint (endpoint t uses bars t-lookback..t). */
export function queryLookback(q: Query): number {
  switch (q.kind) {
    case 'sma_cross':
      return q.period;
    case 'return':
      return q.intervals;
    case 'prior_high_break':
      return q.lookback;
  }
}

/** Marker direction on the chart: breakouts are always upward. */
export function queryDirection(q: Query): 'up' | 'down' {
  return q.kind === 'prior_high_break' ? 'up' : q.direction;
}

/** Stable identity of a rule, for de-duplication and "is this still the active rule" checks. */
export function ruleKey(q: Query): string {
  switch (q.kind) {
    case 'sma_cross':
      return `sma_cross:${q.period}:${q.direction}`;
    case 'return':
      return `return:${q.intervals}:${q.direction}:${q.thresholdPct}`;
    case 'prior_high_break':
      return `prior_high_break:${q.lookback}`;
  }
}

/** Keeps every other indicator on the view and sets the rule's average line (the first SMA entry), adding it if absent. */
export function withSmaIndicator(indicators: readonly Indicator[], period: number): Indicator[] {
  const at = indicators.findIndex((i) => i.kind === 'sma');
  if (at < 0) return [{ kind: 'sma' as const, period }, ...indicators].slice(0, 5);
  return indicators.map((i, k) => (k === at ? { kind: 'sma' as const, period } : i));
}
