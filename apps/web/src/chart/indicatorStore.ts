import type { Indicator } from '@trace/contracts';
import { create } from 'zustand';
import { RSI_COLOR, SLOT_COLORS } from './theme.ts';

/**
 * Indicators the person has drawn on the chart, beyond the rule's own average. Persisted per browser. The id is the
 * canonical key of the indicator (kind plus parameters), so the same indicator can never be added twice.
 */
export type IndicatorSpec =
  | { id: string; kind: 'sma' | 'ema'; period: number; slot: number }
  | { id: string; kind: 'bbands'; period: number; k: string; slot: number }
  | { id: string; kind: 'rsi'; period: number }
  | { id: string; kind: 'volume' };

export type IndicatorDraft =
  | { kind: 'sma' | 'ema'; period: number }
  | { kind: 'bbands'; period: number; k: string }
  | { kind: 'rsi'; period: number }
  | { kind: 'volume' };

export const PERIOD_LIMITS = { sma: [2, 500], ema: [2, 500], bbands: [2, 500], rsi: [2, 100] } as const;
const K_RE = /^(0|[1-9][0-9]?)(\.[0-9]{1,4})?$/;
export const MAX_OVERLAYS = SLOT_COLORS.length;
const STORAGE_KEY = 'trace.chart.indicators.v1';

interface IndicatorState {
  items: IndicatorSpec[];
  menuOpen: boolean;
  hudOpen: boolean;
}

// A function declaration, not a const: load() runs while the store below is created, before later consts exist.
function isOverlay(s: IndicatorSpec): s is Extract<IndicatorSpec, { slot: number }> {
  return 'slot' in s;
}

export const useIndicators = create<IndicatorState>(() => ({ items: load(), menuOpen: false, hudOpen: false }));

export function idFor(d: IndicatorDraft): string {
  switch (d.kind) {
    case 'volume':
      return 'volume';
    case 'bbands':
      return `bbands-${d.period}-${d.k}`;
    default:
      return `${d.kind}-${d.period}`;
  }
}

export function validK(k: string): boolean {
  return K_RE.test(k) && Number(k) > 0 && Number(k) <= 10;
}

function validPeriod(kind: keyof typeof PERIOD_LIMITS, p: unknown): p is number {
  const [lo, hi] = PERIOD_LIMITS[kind];
  return typeof p === 'number' && Number.isInteger(p) && p >= lo && p <= hi;
}

/** Explains why a draft cannot be added, or returns null when it can. */
export function rejectReason(d: IndicatorDraft, items: IndicatorSpec[] = useIndicators.getState().items): string | null {
  if (d.kind !== 'volume' && !validPeriod(d.kind, d.period)) {
    const [lo, hi] = PERIOD_LIMITS[d.kind];
    return `Use a whole number of bars from ${lo} to ${hi}.`;
  }
  if (d.kind === 'bbands' && !validK(d.k)) return 'Use a width from 0.1 to 10 standard deviations.';
  if (items.some((s) => s.id === idFor(d))) return 'That indicator is already on the chart.';
  if (d.kind === 'rsi' && items.some((s) => s.kind === 'rsi')) return 'One RSI pane at a time. Remove the current one first.';
  if ((d.kind === 'sma' || d.kind === 'ema' || d.kind === 'bbands') && items.filter(isOverlay).length >= MAX_OVERLAYS) {
    return `Up to ${MAX_OVERLAYS} overlays besides the rule average. Remove one first.`;
  }
  return null;
}

export function addIndicator(d: IndicatorDraft): string | null {
  const items = useIndicators.getState().items;
  const reason = rejectReason(d, items);
  if (reason) return reason;
  const used = new Set(items.filter(isOverlay).map((s) => s.slot));
  const slot = SLOT_COLORS.findIndex((_, i) => !used.has(i));
  const id = idFor(d);
  const spec: IndicatorSpec =
    d.kind === 'volume' ? { id, kind: 'volume' }
    : d.kind === 'rsi' ? { id, kind: 'rsi', period: d.period }
    : d.kind === 'bbands' ? { id, kind: 'bbands', period: d.period, k: d.k, slot }
    : { id, kind: d.kind, period: d.period, slot };
  useIndicators.setState({ items: [...items, spec] });
  return null;
}

export function removeIndicator(id: string) {
  useIndicators.setState((s) => ({ items: s.items.filter((x) => x.id !== id) }));
}

export function setMenuOpen(open: boolean) {
  useIndicators.setState({ menuOpen: open });
}

export function toggleHud(open?: boolean) {
  useIndicators.setState((s) => ({ hudOpen: open ?? !s.hudOpen }));
}

export function indicatorLabel(s: IndicatorSpec | IndicatorDraft): string {
  switch (s.kind) {
    case 'sma':
      return `SMA ${s.period}`;
    case 'ema':
      return `EMA ${s.period}`;
    case 'bbands':
      return `Bollinger ${s.period}, ${s.k}`;
    case 'rsi':
      return `RSI ${s.period}`;
    case 'volume':
      return 'Volume';
  }
}

export function indicatorColor(s: IndicatorSpec): string | null {
  if (isOverlay(s)) return SLOT_COLORS[s.slot] ?? SLOT_COLORS[0];
  if (s.kind === 'rsi') return RSI_COLOR;
  return null;
}

/** The drawn indicators in the contracts' Indicator shape, for saving with the view. Volume is not part of that union. */
export function indicatorsForView(): Indicator[] {
  const out: Indicator[] = [];
  for (const s of useIndicators.getState().items) {
    if (s.kind === 'volume') continue;
    out.push(s.kind === 'bbands' ? { kind: 'bbands', period: s.period, k: s.k } : { kind: s.kind, period: s.period });
  }
  return out;
}

// ------------------------------------------------------------------ persistence
function load(): IndicatorSpec[] {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Re-validate everything from storage and rebuild through addIndicator's rules, so a hand-edited or older
    // entry can never produce a duplicate, an out-of-range period or a colour clash.
    const items: IndicatorSpec[] = [];
    for (const v of parsed) {
      const d = toDraft(v);
      if (!d || rejectReason(d, items)) continue;
      const used = new Set(items.filter(isOverlay).map((s) => s.slot));
      const wanted = isRecord(v) && typeof v.slot === 'number' && !used.has(v.slot) && v.slot >= 0 && v.slot < SLOT_COLORS.length ? v.slot : SLOT_COLORS.findIndex((_, i) => !used.has(i));
      const id = idFor(d);
      items.push(
        d.kind === 'volume' ? { id, kind: 'volume' }
        : d.kind === 'rsi' ? { id, kind: 'rsi', period: d.period }
        : d.kind === 'bbands' ? { id, kind: 'bbands', period: d.period, k: d.k, slot: wanted }
        : { id, kind: d.kind, period: d.period, slot: wanted },
      );
    }
    return items;
  } catch {
    return [];
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function toDraft(v: unknown): IndicatorDraft | null {
  if (!isRecord(v)) return null;
  switch (v.kind) {
    case 'volume':
      return { kind: 'volume' };
    case 'sma':
    case 'ema':
    case 'rsi':
      return typeof v.period === 'number' ? { kind: v.kind, period: v.period } : null;
    case 'bbands':
      return typeof v.period === 'number' && typeof v.k === 'string' ? { kind: 'bbands', period: v.period, k: v.k } : null;
    default:
      return null;
  }
}

useIndicators.subscribe((s, prev) => {
  if (s.items === prev.items) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s.items));
  } catch {
    // Storage full or disabled: the chart still works, the set just is not remembered.
  }
});
