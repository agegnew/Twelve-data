// S5 live rule watch. When a bar of the active series becomes final (interval_ended + provider_reconciled) and the
// worker preview of the active rule matches at exactly that bar, a notification is offered. Forming or unreconciled
// bars never trigger it; each bar is announced at most once per rule; clicking it re-runs the rule on the server and
// opens the verified evidence, so the notification itself is never treated as a result.
import type { Bar, Query } from '@trace/contracts';
import { create } from 'zustand';
import type { MarketChange, SeriesStore } from './marketStore.ts';
import { draftQuery, draftWithQuery, queryLookback, ruleKey } from './ruleModel.ts';
import { DEFAULT_POLICY, evidenceEndpoint, PINNING_NOTICE, previewRule, runRule, selectEvidence, setDraft, storeFor, useWorkspace, verifiedMatchCount } from './workspace.ts';

const STORAGE_KEY = 'trace.watch.v1';
const MAX_TOASTS = 3;
/** On a resync only the newest bars can be fresh closes; older unseen bars are history, not news. */
const RESYNC_TAIL = 3;

export interface WatchToast {
  id: string;
  seriesKey: string;
  barId: string;
  dataRevision: string;
  query: Query;
  barTime: Bar['time'];
}

interface LiveWatchState {
  enabled: boolean;
  toasts: WatchToast[];
}

function readEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export const useLiveWatch = create<LiveWatchState>(() => ({ enabled: readEnabled(), toasts: [] }));

export function setWatchEnabled(enabled: boolean) {
  useLiveWatch.setState({ enabled, toasts: enabled ? useLiveWatch.getState().toasts : [] });
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Private mode: the choice lasts for this page only.
  }
}

export function dismissToast(id: string) {
  useLiveWatch.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

const isFinal = (b: Bar) => b.quality.phase === 'interval_ended' && b.quality.reconciliation === 'provider_reconciled';

// ------------------------------------------------------------------ store watching
let attachedKey: string | null = null;
let detach: (() => void) | null = null;
let seen = new Set<string>();
let primed = false;
const announced = new Set<string>();
let seq = 0;

function prime(store: SeriesStore) {
  for (const b of store.bars) if (isFinal(b)) seen.add(b.id);
  primed = store.bars.length > 0;
}

function onChange(store: SeriesStore, c: MarketChange) {
  // The first data for a series is history: remember what is already final and announce nothing.
  if (!primed || c.kind === 'prepend') return prime(store);
  const fresh: Bar[] = [];
  if (c.kind === 'update') {
    for (const id of c.ids) {
      const b = store.get(id);
      if (b && isFinal(b) && !seen.has(id)) {
        seen.add(id);
        fresh.push(b);
      }
    }
  } else {
    const tail = Math.max(0, store.bars.length - RESYNC_TAIL);
    store.bars.forEach((b, i) => {
      if (!isFinal(b) || seen.has(b.id)) return;
      seen.add(b.id);
      if (i >= tail) fresh.push(b);
    });
  }
  for (const b of fresh) void check(store, b);
}

function attach(seriesKey: string | null) {
  if (seriesKey === attachedKey) return;
  detach?.();
  detach = null;
  attachedKey = seriesKey;
  seen = new Set();
  primed = false;
  if (!seriesKey) return;
  const store = storeFor(seriesKey);
  prime(store);
  detach = store.subscribe((c) => onChange(store, c));
}

async function check(store: SeriesStore, bar: Bar) {
  const ws = useWorkspace.getState();
  // A pinned view shows frozen data: live closes are not news there, and the toast could not open them.
  if (!useLiveWatch.getState().enabled || ws.pinned || ws.boot !== 'ready' || ws.seriesKey !== store.seriesKey || !store.identity) return;
  const query = draftQuery(ws.draft);
  const key = ruleKey(query);
  const dedupe = `${store.seriesKey}|${bar.id}|${key}`;
  const lookback = queryLookback(query);
  const idx = store.indexOf(bar.id);
  if (announced.has(dedupe) || idx === undefined || idx < lookback) return;
  const dataRevision = store.revision ?? '';
  const preview = await previewRule({
    requestId: `watch_${++seq}`,
    dataRevision,
    bars: store.bars.slice(idx - lookback, idx + 1),
    query,
    scope: { fromIndex: lookback, toIndex: lookback },
    policy: DEFAULT_POLICY,
    unit: store.identity.currency,
  });
  if (!preview?.matchBarIds.includes(bar.id)) return;
  // Re-check after the async hop: the rule, series, pin or toggle may have changed meanwhile.
  const now = useWorkspace.getState();
  if (!useLiveWatch.getState().enabled || now.pinned || now.seriesKey !== store.seriesKey || ruleKey(draftQuery(now.draft)) !== key || announced.has(dedupe)) return;
  announced.add(dedupe);
  const toast: WatchToast = { id: `${bar.id}@${dataRevision}|${key}`, seriesKey: store.seriesKey, barId: bar.id, dataRevision, query, barTime: bar.time };
  useLiveWatch.setState((s) => ({ toasts: [...s.toasts, toast].slice(-MAX_TOASTS) }));
}

/**
 * Opens a notification: applies its rule, runs the verified check on all loaded bars, then selects the evidence that
 * ends at the announced bar. Returns the selected evidence id, or null with an explanatory notice.
 */
export async function openToast(id: string): Promise<string | null> {
  const t = useLiveWatch.getState().toasts.find((x) => x.id === id);
  if (t && useWorkspace.getState().pinning) {
    // runRule refuses while a pin is saving; keep the toast so the match is not lost, and say why nothing opened.
    useWorkspace.setState({ notice: { tone: 'info', text: `${PINNING_NOTICE} A pinned view cannot open live matches: return to live, then open this one.` } });
    return null;
  }
  const ws = useWorkspace.getState();
  if (t && ws.seriesKey === t.seriesKey && ws.pinned) {
    // Keep the toast: the match opens once the person returns to live.
    useWorkspace.setState({ notice: { tone: 'info', text: 'Return to live to open this match. The pinned snapshot does not include it.' } });
    return null;
  }
  dismissToast(id);
  if (!t || ws.seriesKey !== t.seriesKey) return null;
  if (ruleKey(draftQuery(ws.draft)) !== ruleKey(t.query)) setDraft(draftWithQuery(ws.draft, t.query));
  const r = await runRule({ scope: 'loaded' });
  if (!r || r.phase !== 'verified') return null;
  const e = r.evidence.find((x) => evidenceEndpoint(x) === t.barId);
  if (!e) {
    // A partial list (the server stores at most 1,000 matches) cannot show that the match was not confirmed.
    const partial = verifiedMatchCount(r) > r.evidence.length;
    const text = partial
      ? `This match is not among the ${r.evidence.length.toLocaleString('en-US')} listed for this check, so no evidence was opened.`
      : 'The verified check did not confirm this match on the frozen data, so no evidence was opened.';
    useWorkspace.setState({ notice: { tone: 'info', text } });
    return null;
  }
  selectEvidence(e.id);
  return e.id;
}

// ------------------------------------------------------------------ wiring
useWorkspace.subscribe((s, prev) => {
  if (s.seriesKey !== prev.seriesKey) attach(s.seriesKey);
});
attach(useWorkspace.getState().seriesKey);
