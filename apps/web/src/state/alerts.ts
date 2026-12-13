// Price alerts on levels: ring a bell on a line (yours, Trace's, or a support/resistance level) and the page tells
// you when the live price crosses it: a toast, a short chime, and a system notification if those are allowed.
// One-shot: an alert that fired is removed. Kept per series in localStorage. Presentation only (not a rule result).
import { create } from 'zustand';
import { activeStore, useWorkspace } from './workspace.ts';
import { exposeForTests } from '../devHooks.ts';

export interface PriceAlert {
  id: string;
  price: number;
  label: string;
  /** Where the price was when the alert was set; crossing to the other side fires it. */
  side: 'above' | 'below';
}
export interface AlertHit {
  id: string;
  seriesKey: string;
  symbol: string;
  price: number;
  label: string;
  dir: 'up' | 'down';
  at: number;
}

const STORAGE_KEY = 'trace.alerts.v1';

function load(): Record<string, PriceAlert[]> {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, PriceAlert[]> = {};
    for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      out[k] = list.filter((a): a is PriceAlert => !!a && typeof a === 'object' && Number.isFinite((a as PriceAlert).price) && typeof (a as PriceAlert).id === 'string' && ((a as PriceAlert).side === 'above' || (a as PriceAlert).side === 'below'));
    }
    return out;
  } catch {
    return {};
  }
}

export const useAlerts = create<{ bySeries: Record<string, PriceAlert[]>; hits: AlertHit[] }>(() => ({
  bySeries: typeof localStorage === 'undefined' ? {} : load(),
  hits: [],
}));

const key = () => useWorkspace.getState().seriesKey ?? '';
const EMPTY: PriceAlert[] = [];
export const alertsFor = (bySeries: Record<string, PriceAlert[]>, k = key()) => bySeries[k] ?? EMPTY;

function save(bySeries: Record<string, PriceAlert[]>) {
  useAlerts.setState({ bySeries });
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bySeries));
  } catch {
    /* alerts last for this page only */
  }
}

const lastClose = (): number | null => {
  const bars = activeStore()?.bars;
  const c = bars?.[bars.length - 1]?.close;
  return c === undefined ? null : Number(c);
};

type TurnedOff = (seriesKey: string, price: number) => void;
const turnedOff = new Set<TurnedOff>();
/** Called when the person turns a bell off (not when an alert fires). Phone alerts use it to cancel their call. */
export function onAlertTurnedOff(fn: TurnedOff): () => void {
  turnedOff.add(fn);
  return () => turnedOff.delete(fn);
}

/** Turns the alert for this line on or off. Returns whether it is now on. */
export function toggleAlert(id: string, price: number, label: string): boolean {
  const k = key();
  const list = alertsFor(useAlerts.getState().bySeries, k);
  const existing = list.find((a) => a.id === id);
  if (existing) {
    save({ ...useAlerts.getState().bySeries, [k]: list.filter((a) => a.id !== id) });
    for (const fn of turnedOff) fn(k, existing.price);
    return false;
  }
  const now = lastClose();
  if (now === null || !Number.isFinite(price)) return false;
  save({ ...useAlerts.getState().bySeries, [k]: [...list, { id, price, label, side: now >= price ? ('above' as const) : ('below' as const) }].slice(-20) });
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission().catch(() => {});
  return true;
}

export const dismissHit = (id: string) => useAlerts.setState((s) => ({ hits: s.hits.filter((h) => h.id !== id) }));

function chime(): void {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const t = ctx.currentTime;
    for (const [i, f] of [880, 1320].entries()) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.14);
      g.gain.exponentialRampToValueAtTime(0.18, t + i * 0.14 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.14 + 0.35);
      o.connect(g).connect(ctx.destination);
      o.start(t + i * 0.14);
      o.stop(t + i * 0.14 + 0.4);
    }
    setTimeout(() => void ctx.close(), 900);
  } catch {
    /* sound is a nicety */
  }
}

/** Checks the active series' latest close against its alerts. */
function check(): void {
  const k = key();
  const list = alertsFor(useAlerts.getState().bySeries, k);
  if (!list.length || useWorkspace.getState().pinned) return;
  const now = lastClose();
  if (now === null) return;
  const fired = list.filter((a) => (a.side === 'below' ? now >= a.price : now <= a.price));
  if (!fired.length) return;
  save({ ...useAlerts.getState().bySeries, [k]: list.filter((a) => !fired.includes(a)) });
  const symbol = activeStore()?.identity?.symbol ?? k;
  const hits = fired.map((a): AlertHit => ({ id: `${a.id}:${Date.now()}`, seriesKey: k, symbol, price: a.price, label: a.label, dir: a.side === 'below' ? 'up' : 'down', at: Date.now() }));
  useAlerts.setState((s) => ({ hits: [...s.hits, ...hits].slice(-3) }));
  chime();
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
    for (const h of hits) new Notification(`${h.symbol} crossed ${h.label}`, { body: `Price moved ${h.dir} through ${h.price}`, tag: h.id });
  }
}

useWorkspace.subscribe((s, prev) => {
  if (s.marketVersion !== prev.marketVersion) check();
});

// Test hook for headless checks.
exposeForTests({ __traceAlerts: () => ({ ...useAlerts.getState(), seriesKey: key(), last: lastClose() }) });
