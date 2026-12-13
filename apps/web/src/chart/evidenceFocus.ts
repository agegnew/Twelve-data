import type { Bar, EvidenceStatus } from '@trace/contracts';
/** Line dash styles for evidence operands (drawn by ChartController). */
export const LineStyle = { Solid: 0, Dotted: 1, Dashed: 2, LargeDashed: 3 } as const;
export type LineStyle = (typeof LineStyle)[keyof typeof LineStyle];
import { barTime } from '../format.ts';
import type { PriceLineSpec } from './ChartController.ts';
import { displayDecimal } from './legend.ts';

/** What the chart needs to draw one evidence item. Built from an Evidence plus its endpoint bar id. */
export interface EvidenceFocusInput {
  endpointBarId: string;
  inputBarIds: string[];
  operands: Array<{ name: string; value: string; unit: string }>;
  formulaId: string;
  status: EvidenceStatus;
}

/** The status pill shown above the chart while an evidence item is focused. */
export interface FocusInfo {
  endpointBarId: string;
  status: EvidenceStatus;
  /** Sentence for the pill, e.g. "Match: C[t] > SMA[t] and C[t−1] ≤ SMA[t−1]". */
  text: string;
}

export interface OperandLine extends PriceLineSpec {
  style?: LineStyle;
}

const lookbackOf = (e: EvidenceFocusInput) => Math.max(1, e.inputBarIds.length - 1);

function formulaText(e: EvidenceFocusInput): string {
  const n = lookbackOf(e);
  switch (e.formulaId) {
    case 'sma_cross_up_v1':
      return 'C[t] > SMA[t] and C[t−1] ≤ SMA[t−1]';
    case 'sma_cross_down_v1':
      return 'C[t] < SMA[t] and C[t−1] ≥ SMA[t−1]';
    case 'return_up_v1':
      return `return over ${n} bars > threshold`;
    case 'return_down_v1':
      return `return over ${n} bars < −threshold`;
    case 'prior_high_break_v1':
      return `C[t] > highest high of the ${n} bars before t`;
    default:
      return e.formulaId;
  }
}

export function focusPill(e: EvidenceFocusInput): FocusInfo {
  const f = formulaText(e);
  const text =
    e.status === 'match' ? `Match: ${f}`
    : e.status === 'no_match' ? `No match: ${f} does not hold at t`
    : e.status === 'insufficient_data' ? `Insufficient data to check ${f}`
    : `Unavailable: ${f} could not be checked`;
  return { endpointBarId: e.endpointBarId, status: e.status, text };
}

/**
 * Operand price lines. The price is a chart coordinate only; the title carries the engine's decimal string (cut with
 * an ellipsis only past 8 decimals). Values at t−1 are dotted, values at t dashed.
 */
export function evidenceLines(e: EvidenceFocusInput): OperandLine[] {
  const n = lookbackOf(e);
  const value = (name: string) => e.operands.find((o) => o.name === name)?.value;
  const line = (name: string, label: string, tone: PriceLineSpec['tone'], style: LineStyle): OperandLine | null => {
    const v = value(name);
    const price = v === undefined ? Number.NaN : Number(v);
    if (v === undefined || !Number.isFinite(price)) return null;
    return { id: `focus-${name}`, price, title: `${label} ${displayDecimal(v, 8)}`, tone, style };
  };
  let lines: Array<OperandLine | null> = [];
  if (e.formulaId.startsWith('sma_cross_')) {
    lines = [
      line('previousClose', 'C[t−1]', 'close', LineStyle.Dotted),
      line('previousSma', `SMA${n}[t−1]`, 'average', LineStyle.Dotted),
      line('currentClose', 'C[t]', 'close', LineStyle.Dashed),
      line('currentSma', `SMA${n}[t]`, 'average', LineStyle.Dashed),
    ];
  } else if (e.formulaId.startsWith('return_')) {
    lines = [line('baselineClose', `C[t−${n}]`, 'close', LineStyle.Dotted), line('currentClose', 'C[t]', 'close', LineStyle.Dashed)];
  } else if (e.formulaId === 'prior_high_break_v1') {
    lines = [line('priorHigh', 'Prior high', 'boundary', LineStyle.Dashed), line('currentClose', 'C[t]', 'close', LineStyle.Dashed)];
  }
  return lines.filter((l): l is OperandLine => l !== null);
}

/** Bars to shade (the ones that decide the rule) and the endpoint t, as indexes into the current bars. */
export function focusBars(
  e: EvidenceFocusInput,
  indexOf: (id: string) => number | undefined,
  barAt: (i: number) => Bar | undefined,
): { bars: number[]; event: number; label: string } | null {
  const t = indexOf(e.endpointBarId);
  if (t === undefined) return null;
  const end = barAt(t);
  let other: number | undefined;
  if (e.formulaId.startsWith('sma_cross_')) other = t - 1;
  else if (e.formulaId.startsWith('return_')) other = e.inputBarIds[0] ? indexOf(e.inputBarIds[0]) : undefined;
  else if (e.formulaId === 'prior_high_break_v1') {
    const high = e.operands.find((o) => o.name === 'priorHigh')?.value;
    const id = e.inputBarIds.find((bid) => bid !== e.endpointBarId && barAt(indexOf(bid) ?? -1)?.high === high);
    other = id ? indexOf(id) : undefined;
  }
  const bars = other !== undefined && other >= 0 && other !== t ? [other, t] : [t];
  return { bars, event: t, label: `t · ${barTime(end)}` };
}
