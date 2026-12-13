// Pure text for rules, evidence and exports. No DOM and no React, so it is unit-tested directly.
// Display rounding lives here and only here; every function that rounds also hands back the exact string.
import type { BarRange, Evidence, Query, QueryEvaluationResponse, Snapshot } from '@trace/contracts';
import { D, parseDecimal } from '@trace/engine';

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ display rounding
export interface Shown {
  text: string;
  exact: string;
  rounded: boolean;
}

/** Rounds a decimal string half-to-even for display. Values with few decimals are shown untouched (no padding). */
export function displayDecimal(value: string, maxDecimals = 4): Shown {
  const d = parseDecimal(value);
  const frac = value.split('.')[1] ?? '';
  if (d === null || frac.length <= maxDecimals) return { text: value, exact: value, rounded: false };
  return { text: d.toDecimalPlaces(maxDecimals, D.ROUND_HALF_EVEN).toFixed(maxDecimals), exact: value, rounded: true };
}

/** "+3.12%", "−0.40%", "0.00%". Uses a typographic minus for display only; exports keep ASCII decimals. */
export function displayPct(value: string, decimals = 2): Shown {
  const d = parseDecimal(value);
  if (d === null) return { text: value, exact: value, rounded: false };
  const fixed = d.toDecimalPlaces(decimals, D.ROUND_HALF_EVEN);
  const body = fixed.abs().toFixed(decimals);
  const sign = fixed.isZero() ? '' : fixed.isNegative() ? '−' : '+';
  return { text: `${sign}${body}%`, exact: value, rounded: !fixed.eq(d) };
}

/**
 * Fewest decimals (at least `min`) at which a and b display differently, so a displayed comparison never reads as a
 * tie when the exact values differ. Half-even rounding is monotonic, so the displayed order always matches the exact
 * order. Equal or unparsable values keep `min`.
 */
export function separatingDecimals(a: string, b: string, min = 2, max = 12): number {
  const da = parseDecimal(a);
  const db = parseDecimal(b);
  if (da === null || db === null || da.eq(db)) return min;
  for (let dp = min; dp < max; dp++) {
    if (!da.toDecimalPlaces(dp, D.ROUND_HALF_EVEN).eq(db.toDecimalPlaces(dp, D.ROUND_HALF_EVEN))) return dp;
  }
  return max;
}

/** displayDecimal / displayPct of `value` with enough decimals to stay distinct from `other`. */
export function displayAgainst(value: string, other: string | undefined, min: number, pct = false): Shown {
  const dp = other === undefined ? min : separatingDecimals(value, other, min);
  return pct ? displayPct(value, dp) : displayDecimal(value, dp);
}

/** The bound a return is compared with: +threshold for an upward rule, −threshold for a downward one. */
export function signedThresholdPct(formulaId: string, thresholdPct: string): string {
  if (formulaId !== 'return_down_v1' || /^0(\.0+)?$/.test(thresholdPct)) return thresholdPct;
  return `-${thresholdPct}`;
}

// ------------------------------------------------------------------ rules in words
export function resultNoun(q: Query): { one: string; many: string } {
  switch (q.kind) {
    case 'sma_cross':
      return { one: 'crossing', many: 'crossings' };
    case 'return':
      return { one: 'move', many: 'moves' };
    case 'prior_high_break':
      return { one: 'breakout', many: 'breakouts' };
  }
}

export function countMatches(q: Query, n: number): string {
  const noun = resultNoun(q);
  return plural(n, noun.one, noun.many);
}

export function runLabel(q: Query): string {
  return `Find ${resultNoun(q).many}`;
}

const barsWord = (n: number) => (n === 1 ? 'bar' : 'bars');

/** One plain sentence that says exactly what counts as a match. */
export function ruleSentence(q: Query): string {
  switch (q.kind) {
    case 'sma_cross':
      return q.direction === 'up'
        ? `A match is a close above its ${q.period}-bar average, when the close before was at or below its own.`
        : `A match is a close below its ${q.period}-bar average, when the close before was at or above its own.`;
    case 'return': {
      const base = q.intervals === 1 ? 'the previous close' : `the close ${q.intervals} bars earlier`;
      return `A match is a close more than ${q.thresholdPct}% ${q.direction === 'up' ? 'above' : 'below'} ${base}.`;
    }
    case 'prior_high_break':
      return `A match is a close above the highest high of the ${q.lookback} ${barsWord(q.lookback)} before it. Its own high is not counted.`;
  }
}

export function resultHeading(q: Query): string {
  switch (q.kind) {
    case 'sma_cross':
      return `Crossings ${q.direction === 'up' ? 'above' : 'below'} the ${q.period}-bar average`;
    case 'return':
      return `${q.direction === 'up' ? 'Rises' : 'Falls'} of more than ${q.thresholdPct}% over ${q.intervals} ${barsWord(q.intervals)}`;
    case 'prior_high_break':
      return `Closes above the prior ${q.lookback}-bar high`;
  }
}

/** Short title for a live-watch notification. */
export function newMatchTitle(q: Query): string {
  switch (q.kind) {
    case 'sma_cross':
      return `New ${q.period}-bar average ${q.direction === 'up' ? '↑' : '↓'} cross`;
    case 'return':
      return `New ${q.intervals}-bar move ${q.direction === 'up' ? '↑' : '↓'} over ${q.thresholdPct}%`;
    case 'prior_high_break':
      return `New break above the ${q.lookback}-bar high`;
  }
}

// ------------------------------------------------------------------ formulas and operands
/** The exact predicate each formula decides, in the notation of DOMAIN_MODEL. */
export function predicateLine(formulaId: string): string | null {
  switch (formulaId) {
    case 'sma_cross_up_v1':
      return 'C[t-1] ≤ SMA[t-1] and C[t] > SMA[t]';
    case 'sma_cross_down_v1':
      return 'C[t-1] ≥ SMA[t-1] and C[t] < SMA[t]';
    case 'return_up_v1':
      return 'R = 100 × (C[t]/C[t-k] − 1) > threshold';
    case 'return_down_v1':
      return 'R = 100 × (C[t]/C[t-k] − 1) < −threshold';
    case 'prior_high_break_v1':
      return 'C[t] > max(H[t-N..t-1])';
    case 'next_close_above_sma_v1':
      return 'p × (N−1) > S, so the next close p is above its average exactly when p > S/(N−1)';
    default:
      return null;
  }
}

export type FormulaFamily = 'sma_cross' | 'return' | 'prior_high_break' | 'next_close' | 'other';

export function formulaFamily(formulaId: string): FormulaFamily {
  if (formulaId.startsWith('sma_cross_')) return 'sma_cross';
  if (formulaId.startsWith('return_')) return 'return';
  if (formulaId.startsWith('prior_high_break')) return 'prior_high_break';
  if (formulaId.startsWith('next_close')) return 'next_close';
  return 'other';
}

/**
 * The rule's window length as recorded by the evidence itself (inputBarIds spans t-N..t), so labels stay right even
 * for evidence shown without its query (e.g. from an agent trace).
 */
export function evidenceWindow(e: Pick<Evidence, 'inputBarIds' | 'formulaId'>): number {
  return Math.max(0, e.inputBarIds.length - 1);
}

/**
 * The bar that set the prior high. The engine keeps the first bar with the strictly greatest high, so the first bar in
 * the prior window whose high equals priorHigh (exact decimal equality) is that bar. Null when bars are not loaded.
 */
export function priorHighBarId(e: Pick<Evidence, 'inputBarIds' | 'operands'>, highOf: (barId: string) => string | undefined): string | null {
  const target = parseDecimal(e.operands.find((o) => o.name === 'priorHigh')?.value);
  if (target === null) return null;
  for (const id of e.inputBarIds.slice(0, -1)) {
    const h = parseDecimal(highOf(id));
    if (h !== null && h.eq(target)) return id;
  }
  return null;
}

/** Plain label for an operand name. `n` is the period, interval count or lookback of the formula. */
export function operandLabel(name: string, n: number): string {
  switch (name) {
    case 'previousClose':
      return 'Previous close';
    case 'previousSma':
      return `Previous ${n}-bar average`;
    case 'currentClose':
      return 'Close';
    case 'currentSma':
      return `${n}-bar average`;
    case 'baselineClose':
      return `Close ${n} ${barsWord(n)} earlier`;
    case 'returnPct':
      return 'Return';
    case 'thresholdPct':
      return 'Threshold';
    case 'priorHigh':
      return `Highest high of the previous ${n} ${barsWord(n)}`;
    case 'assumedNextClose':
      return 'Assumed next close (hypothetical)';
    case 'hypotheticalSma':
      return `Hypothetical next ${n}-bar average`;
    case 'boundary':
      return 'Boundary close';
    default:
      if (/^preceding\d*Sum$/.test(name) || name === 'precedingSum') return `Sum of the last ${Math.max(1, n - 1)} closes`;
      return name;
  }
}

// ------------------------------------------------------------------ reasons
export function reasonText(code: string, n: number, lookback: number): string {
  const closes = plural(n, 'close');
  const verb = (one: string, many: string) => (n === 1 ? one : many);
  switch (code) {
    case 'INSUFFICIENT_WARMUP':
      return `${closes} near the start ${verb('needs', 'need')} ${plural(lookback, 'earlier bar')}`;
    case 'INPUT_NOT_RECONCILED':
      return `${closes} ${verb('uses', 'use')} a bar still forming or awaiting the provider's final values`;
    case 'WINDOW_NOT_COVERED':
      return `${closes} ${verb('spans', 'span')} a gap in the data`;
    case 'UNKNOWN_INTERVAL_END':
      return `${closes} ${verb('has', 'have')} no known interval end`;
    case 'INVALID_PRICE':
      return `${closes} ${verb('has', 'have')} an invalid price`;
    case 'NONPOSITIVE_BASELINE':
      return `${closes} ${verb('has', 'have')} a zero or negative earlier close, so no return exists`;
    default:
      return `${closes}: ${code}`;
  }
}

// ------------------------------------------------------------------ export (CSV / JSON)
export interface ExportInput {
  query: Query;
  evaluation: QueryEvaluationResponse;
  snapshot: Snapshot | null;
  evidence: readonly Evidence[];
  searchRange: BarRange;
  /** Exact time of a bar as sent by the server (ISO instant or session date); null when the bar is not loaded. */
  endpointTime: (barId: string) => string | null;
  exportedAt: string;
}

const endpointOf = (e: Evidence) => e.inputBarIds[e.inputBarIds.length - 1] ?? '';
const DECIMAL_CELL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/**
 * RFC 4180 cell. Decimal strings pass through exactly. Any other text that a spreadsheet would run as a formula
 * (leading = + - @ or a control character) is prefixed with an apostrophe.
 */
export function csvCell(value: string): string {
  let v = value;
  if (!DECIMAL_CELL.test(v) && /^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function buildEvidenceCsv(input: ExportInput): string {
  const names: string[] = [];
  for (const e of input.evidence) for (const o of e.operands) if (!names.includes(o.name)) names.push(o.name);
  const header = [
    'endpoint_time',
    'endpoint_bar_id',
    'status',
    'formula',
    ...names.flatMap((n) => [n, `${n}_unit`]),
    'result_value',
    'result_unit',
    'reasons',
    'evidence_id',
    'snapshot_id',
    'query_hash',
  ];
  const rows = input.evidence.map((e) => {
    const endpoint = endpointOf(e);
    const byName = new Map(e.operands.map((o) => [o.name, o]));
    return [
      input.endpointTime(endpoint) ?? '',
      endpoint,
      e.status,
      e.formulaId,
      ...names.flatMap((n) => {
        const o = byName.get(n);
        return [o?.value ?? '', o?.unit ?? ''];
      }),
      e.result?.value ?? '',
      e.result?.unit ?? '',
      e.reasons.join(';'),
      e.id,
      e.snapshotId,
      e.queryHash,
    ];
  });
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function buildEvidenceJson(input: ExportInput): string {
  const { evaluation: ev, snapshot: s } = input;
  const synthetic = s?.series.provider === 'synthetic_fixture';
  const doc = {
    format: 'trace.evaluation-export.v1',
    exportedAt: input.exportedAt,
    note: 'Verified on the server against a frozen snapshot. Every decimal is the exact string the engine produced.',
    dataSource: s ? (synthetic ? 'Synthetic feed generated by Trace, not market data' : s.series.provider) : null,
    rule: { query: input.query, sentence: ruleSentence(input.query), predicate: predicateLine(input.evidence[0]?.formulaId ?? '') },
    evaluation: {
      evaluationId: ev.evaluationId,
      operation: ev.operation,
      snapshotId: ev.snapshotId,
      dataRevision: ev.dataRevision,
      engineVersion: ev.engineVersion,
      queryHash: ev.queryHash,
      status: ev.status,
      policy: ev.policy,
      reasons: ev.reasons,
      summary: ev.summary ?? null,
      scope: input.searchRange,
      evidenceCount: input.evidence.length,
      // The server stores at most 1,000 matches, so its last page can end (nextCursor null) before every match: the
      // summary's total decides whether this file holds all of them.
      allEvidenceIncluded: ev.nextCursor === null && (ev.summary?.matches ?? input.evidence.length) <= input.evidence.length,
    },
    snapshot: s
      ? {
          id: s.id,
          series: s.series,
          dataRevision: s.dataRevision,
          contentHash: s.contentHash,
          engineVersion: s.engineVersion,
          capturedAt: s.capturedAt,
          cutoffAt: s.cutoffAt,
          barCount: s.barCount,
          context: s.context,
          policy: s.policy,
        }
      : null,
    evidence: input.evidence.map((e) => ({ ...e, endpointBarId: endpointOf(e), endpointTime: input.endpointTime(endpointOf(e)) })),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export function exportFileName(snapshot: Snapshot | null, evaluationId: string, ext: 'csv' | 'json'): string {
  const parts = ['trace', snapshot?.series.symbol, snapshot?.series.interval, evaluationId].filter((p): p is string => !!p);
  return `${parts.join('-').replace(/[^A-Za-z0-9._-]+/g, '-')}.${ext}`;
}
