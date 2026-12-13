import { useEffect, useState } from 'react';
import { apiRequest, ApiFailure } from '../api.ts';
import { ago, count, shortId } from '../format.ts';
import { activeSource, activeStore, useWorkspace } from '../state/workspace.ts';
import { openOverlay, SHELL_EVENTS } from './hotkeys.ts';

const USAGE_REFRESH_MS = 120_000;

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

interface Usage {
  used: number;
  limit: number | null;
  period: 'today' | 'this minute' | null;
}

type Loose = Record<string, unknown>;
const int = (...vs: unknown[]): number | null => {
  for (const v of vs) {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  return null;
};

const obj = (v: unknown): Loose | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : null);

/**
 * Reads GET /api/v1/market/usage: the server's own credit governor (what this server spent today or this minute),
 * else the provider's /api_usage figures when present.
 */
function normalizeUsage(body: unknown): Usage | null {
  const root = obj(body);
  if (!root) return null;
  const governor = obj(root.governor);
  const perDay = obj(governor?.perDay);
  const perMinute = obj(governor?.perMinute);
  const provider = obj(root.provider) ?? obj(root.usage);
  const dayUsed = int(perDay?.used);
  if (dayUsed !== null) return { used: dayUsed, limit: int(perDay?.limit), period: 'today' };
  const providerDay = int(provider?.dailyUsage, provider?.daily_usage);
  if (providerDay !== null) return { used: providerDay, limit: int(provider?.planDailyLimit, provider?.plan_daily_limit), period: 'today' };
  const minuteUsed = int(perMinute?.used, provider?.currentUsage, provider?.current_usage);
  if (minuteUsed !== null) return { used: minuteUsed, limit: int(perMinute?.limit, provider?.planLimit, provider?.plan_limit), period: 'this minute' };
  return null;
}

let usageUnsupported = false;

function useUsage(): Usage | null {
  const [usage, setUsage] = useState<Usage | null>(null);
  // The route needs the session cookie, which exists only once the workspace has booted.
  const ready = useWorkspace((s) => s.boot === 'ready');
  useEffect(() => {
    if (usageUnsupported || !ready) return;
    const ctrl = new AbortController();
    const load = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        // provider=0: only this server's own counters, which cost no Twelve Data credit to read.
        setUsage(normalizeUsage(await apiRequest<unknown>('GET', '/api/v1/market/usage?provider=0', undefined, ctrl.signal)));
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 422)) {
          usageUnsupported = true;
          window.clearInterval(timer);
          setUsage(null);
        }
      }
    };
    const timer = window.setInterval(() => void load(), USAGE_REFRESH_MS);
    void load();
    return () => {
      ctrl.abort();
      window.clearInterval(timer);
    };
  }, [ready]);
  return usage;
}

const btn = 'flex h-7 items-center gap-1.5 rounded px-2 text-ink-300 hover:bg-ink-800 hover:text-ink-100';

/** The later of the provider's observation time and the moment this browser last received prices. */
function freshest(observed: string | null, receivedMs: number): string | null {
  const o = observed ? Date.parse(observed) : 0;
  return Math.max(o, receivedMs) > 0 ? new Date(Math.max(o, receivedMs)).toISOString() : null;
}

/** Thin footer with the plain facts about the data on screen: transport, freshness, bars, revision and credits. */
export function StatusBar() {
  const streamState = useWorkspace((s) => s.streamState);
  const pinned = useWorkspace((s) => s.pinned);
  useWorkspace((s) => s.statusVersion);
  useWorkspace((s) => s.marketVersion);
  const now = useNow();
  const usage = useUsage();

  const store = activeStore();
  const status = store?.status ?? null;
  const synthetic = store?.identity?.provider === 'synthetic_fixture';
  const bars = activeSource()?.bars.length ?? 0;
  const revision = pinned ? pinned.snapshot.dataRevision : (store?.revision ?? null);

  let tone = 'bg-ink-400';
  let wording = 'Connecting to Trace';
  if (streamState !== 'open') {
    tone = 'bg-warn';
    wording = streamState === 'connecting' ? 'Connecting' : 'Reconnecting';
  } else if (synthetic) {
    tone = 'bg-warn';
    wording = 'Synthetic data';
  } else if (status) {
    tone = status.transport === 'live' ? 'bg-rise' : status.transport === 'connecting' ? 'bg-ink-400' : 'bg-warn';
    const d = status.detail ?? '';
    wording =
      status.transport !== 'live'
        ? d.split(/[:;(]/)[0]!.trim() || status.transport
        : /Live trades/.test(d)
          ? 'Live · Twelve Data + Binance trades'
          : /price stream/.test(d)
            ? 'Live · Twelve Data'
            : 'Twelve Data · polling';
  }

  return (
    <footer className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-4 gap-y-0.5 px-5 py-0.5 text-2xs text-ink-400">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${tone}`} aria-hidden="true" />
        <span className="truncate" role="status" title={status?.detail ?? undefined}>
          {wording}
        </span>
        {streamState === 'open' && status && <span className="num shrink-0">· updated {ago(freshest(status.lastObservationAt, store?.lastUpdateAt ?? 0), now)}</span>}
      </span>
      <span className="num" title={revision ? `Data revision ${revision}` : undefined}>
        {pinned ? `${count(bars, 'bar')} · snapshot` : count(bars, 'bar')}
      </span>
      {usage && (
        <span className="num max-sm:hidden" title="Twelve Data API credits used by this server">
          {usage.used.toLocaleString('en-US')}
          {usage.limit !== null && `/${usage.limit.toLocaleString('en-US')}`} credits
        </span>
      )}
      <span className="ml-auto flex items-center gap-1">
        <button type="button" className={btn} onClick={() => window.dispatchEvent(new Event(SHELL_EVENTS.toggleHud))} title="Show or hide the speed HUD (P)" aria-keyshortcuts="P">
          Speed
        </button>
        <button type="button" className={btn} onClick={() => openOverlay('shortcuts')} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" aria-keyshortcuts="?">
          <span aria-hidden="true" className="font-medium">
            ?
          </span>
        </button>
      </span>
    </footer>
  );
}
