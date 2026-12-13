// Agent Pen, browser side: creates the private live link, publishes what this tab shows (only what the person can
// see), and applies what their agent sends back over a server-sent event stream: drawings (labelled "Agent") and
// chart changes (checked here exactly like the copilot's). The link survives a reload for as long as the server
// keeps it; when it ends (revoked, expired, server restarted) the tab says so instead of retrying forever.
import { create } from 'zustand';
import type { AgentAction, AgentDrawing, Bar } from '@trace/contracts';
import { apiRequest } from '../api.ts';
import { applyActions } from '../ai/actions.ts';
import { clearDrawings, drawingKey, showDrawings, useDrawings } from '../ai/drawings.ts';
import { describeEchoes, useEchoes } from '../ai/echoes.tsx';
import { describeDrawing } from '../ai/history.ts';
import { indicatorLabel, useIndicators } from '../chart/indicatorStore.ts';
import { describeUserDrawings, useUserDraw, viewLine } from '../draw/userDraw.ts';
import { alertsFor, useAlerts } from '../state/alerts.ts';
import { activeStore, getChart, useWorkspace } from '../state/workspace.ts';

export interface LiveLinkInfo {
  id: string;
  token: string;
  mcpUrl: string;
  expiresAt: string;
}
export interface LiveActivity {
  at: string;
  client: string;
  tool: string;
  summary: string;
}
export interface AgentEye {
  text: string;
  structured: Record<string, unknown>;
  activity: LiveActivity[];
  lastAgentAt: string | null;
}

interface PenState {
  link: LiveLinkInfo | null;
  status: 'off' | 'starting' | 'live' | 'reconnecting' | 'ended';
  note: string | null;
  activity: LiveActivity[];
  eye: AgentEye | null;
  /** The last thing the agent changed or drew, shown as a short flash in the panel. */
  last: { at: number; text: string } | null;
}

export const usePen = create<PenState>(() => ({ link: null, status: 'off', note: null, activity: [], eye: null, last: null }));
const set = (p: Partial<PenState>) => usePen.setState(p);

const STORE_KEY = 'trace.livepen.v1';
const remember = (l: LiveLinkInfo | null) => {
  try {
    if (l) localStorage.setItem(STORE_KEY, JSON.stringify(l));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    /* the link lasts for this page only */
  }
};

// ------------------------------------------------------------------------------------------------ the view

const DEC = /^-?\d{1,15}(?:\.\d{1,20})?$/;
const decOr = (v: string) => (DEC.test(v) ? v : null);
const timeOf = (b: Bar) => (b.time.kind === 'instant' ? b.time.timestamp : b.time.date);
let applied: string[] = [];

/** What this tab shows, in the shape the server accepts (LiveViewBody). Null until a chart is on screen. */
export function buildView(): Record<string, unknown> | null {
  const chart = getChart();
  const id = activeStore()?.identity;
  if (!chart || !id) return null;
  const bars = chart.loadedBars();
  const vis = chart.visibleBars();
  const last = bars[bars.length - 1];
  const ohlc = last ? [last.open, last.high, last.low, last.close].map(decOr) : [];
  const { items, hidden } = useDrawings.getState();
  return {
    seriesKey: id.seriesKey,
    symbol: id.symbol,
    interval: id.interval,
    provider: id.provider,
    visible: vis ? { fromBarId: bars[vis.from]!.id, toBarId: bars[vis.to]!.id, count: vis.to - vis.from + 1 } : null,
    latest: last && ohlc.every(Boolean) ? { barId: last.id, time: timeOf(last).slice(0, 40), open: ohlc[0], high: ohlc[1], low: ohlc[2], close: ohlc[3], forming: last.quality.phase === 'forming' } : null,
    summary: (viewLine() ?? `${id.symbol} ${id.interval}`).slice(0, 400),
    indicators: useIndicators.getState().items.map((s) => indicatorLabel(s).slice(0, 40)).slice(0, 12),
    drawings: describeUserDrawings({ fresh: useUserDraw.getState().fresh }).map((t) => t.slice(0, 300)).slice(-40),
    marks: items
      .filter((d) => !hidden.includes(drawingKey(d)))
      .map((d) => `${d.by === 'agent' ? 'Agent' : 'Trace'}: ${describeDrawing(d)}`.slice(0, 300))
      .slice(-40),
    alerts: alertsFor(useAlerts.getState().bySeries)
      .map((a) => ({ price: String(a.price), label: a.label.slice(0, 80) }))
      .filter((a) => DEC.test(a.price))
      .slice(0, 20),
    echoes: describeEchoes().map((t) => t.slice(0, 300)).slice(0, 6),
    applied: applied.map((t) => t.slice(0, 200)).slice(0, 8),
  };
}

let lastSent = '';
let lastSentAt = 0;
let publishing = false;
let pending = false;

async function publish(force = false): Promise<void> {
  const link = usePen.getState().link;
  if (!link || usePen.getState().status === 'ended') return;
  const view = buildView();
  if (!view) return;
  const body = JSON.stringify(view);
  if (!force && body === lastSent && Date.now() - lastSentAt < 30_000) return;
  if (publishing) {
    pending = true;
    return;
  }
  publishing = true;
  try {
    await apiRequest('PUT', `/api/v1/live-links/${link.id}/view`, view);
    lastSent = body;
    lastSentAt = Date.now();
  } catch (err) {
    if ((err as { status?: number }).status === 404) endLocally('This link has ended (it expired, was ended, or the server restarted). Create a new one.');
  } finally {
    publishing = false;
    if (pending) {
      pending = false;
      void publish();
    }
  }
}

let soon: ReturnType<typeof setTimeout> | null = null;
/** Publishes shortly after a change (coalesced). */
function publishSoon(): void {
  if (soon) return;
  soon = setTimeout(() => {
    soon = null;
    void publish();
  }, 250);
}

// ------------------------------------------------------------------------------------------------ events

let source: EventSource | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let unsubs: Array<() => void> = [];

function flash(text: string): void {
  set({ last: { at: Date.now(), text } });
}

function onDraw(e: { drawings: AgentDrawing[]; clear: boolean; by: string }): void {
  if (e.clear) clearDrawings();
  if (e.drawings.length) showDrawings(e.drawings.map((d) => ({ ...d, by: 'agent' as const })));
  flash(e.drawings.length ? `${e.by} drew ${e.drawings.length} mark${e.drawings.length === 1 ? '' : 's'}` : `${e.by} cleared the marks`);
  publishSoon();
}

async function onActions(e: { actions: AgentAction[]; by: string }): Promise<void> {
  const key = useWorkspace.getState().seriesKey ?? '';
  const out = await applyActions(e.actions, key);
  applied = out.map((a) => `${a.ok ? '' : 'Not done: '}${a.text}`);
  flash(`${e.by}: ${applied.join('; ')}`);
  await publish(true);
}

function connect(link: LiveLinkInfo): void {
  source?.close();
  const es = new EventSource(`/api/v1/live-links/${link.id}/events`, { withCredentials: true });
  source = es;
  es.onopen = () => {
    if (source === es) set({ status: 'live', note: null });
    void publish(true);
  };
  es.addEventListener('draw', (m) => onDraw(JSON.parse((m as MessageEvent).data)));
  es.addEventListener('actions', (m) => void onActions(JSON.parse((m as MessageEvent).data)));
  es.addEventListener('activity', (m) => {
    const { item } = JSON.parse((m as MessageEvent).data) as { item: LiveActivity };
    set({ activity: [...usePen.getState().activity, item].slice(-40) });
  });
  es.addEventListener('ended', () => endLocally('The link was ended.'));
  es.onerror = () => {
    if (source !== es) return;
    set({ status: 'reconnecting' });
    // The browser retries by itself; find out whether the link still exists so a dead one stops retrying.
    apiRequest('GET', `/api/v1/live-links/${link.id}/agent-view`).catch((err: { status?: number }) => {
      if (err.status === 404 && source === es) endLocally('This link has ended (it expired or the server restarted). Create a new one.');
    });
  };
  if (!ticker) ticker = setInterval(() => void publish(), 1500);
  if (!unsubs.length) {
    unsubs = [
      useUserDraw.subscribe(publishSoon),
      useDrawings.subscribe(publishSoon),
      useIndicators.subscribe(publishSoon),
      useAlerts.subscribe(publishSoon),
      useEchoes.subscribe(publishSoon),
      useWorkspace.subscribe((s, p) => s.seriesKey !== p.seriesKey && publishSoon()),
    ];
  }
}

function stop(): void {
  source?.close();
  source = null;
  if (ticker) clearInterval(ticker);
  ticker = null;
  for (const u of unsubs) u();
  unsubs = [];
  lastSent = '';
}

function endLocally(note: string): void {
  stop();
  remember(null);
  set({ link: null, status: 'ended', note, eye: null });
}

// ------------------------------------------------------------------------------------------------ actions

export async function createLink(): Promise<void> {
  set({ status: 'starting', note: null });
  try {
    const link = await apiRequest<LiveLinkInfo>('POST', '/api/v1/live-links');
    remember(link);
    applied = [];
    set({ link, activity: [], eye: null, last: null });
    connect(link);
  } catch (err) {
    const msg = (err as { body?: { error?: { message?: string } } }).body?.error?.message;
    set({ status: 'off', note: msg ?? 'Could not create the link. Try again.' });
  }
}

export async function endLink(): Promise<void> {
  const link = usePen.getState().link;
  stop();
  remember(null);
  set({ link: null, status: 'off', note: null, eye: null, activity: [] });
  if (link) await apiRequest('DELETE', `/api/v1/live-links/${link.id}`).catch(() => undefined);
}

/** Re-opens a link from an earlier page load, if the server still has it. Called once the workspace is ready. */
export async function resumeLink(): Promise<void> {
  if (usePen.getState().link) return;
  let saved: LiveLinkInfo | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as LiveLinkInfo | null;
  } catch {
    saved = null;
  }
  if (!saved?.id || !saved.token || Date.parse(saved.expiresAt) <= Date.now()) return remember(null);
  try {
    const eye = await apiRequest<AgentEye>('GET', `/api/v1/live-links/${saved.id}/agent-view`);
    set({ link: saved, status: 'starting', activity: eye.activity, eye });
    connect(saved);
  } catch {
    remember(null);
  }
}

/** The Agent's-eye view: exactly what get_view returns to the agent right now. */
export async function refreshEye(): Promise<void> {
  const link = usePen.getState().link;
  if (!link) return;
  try {
    const eye = await apiRequest<AgentEye>('GET', `/api/v1/live-links/${link.id}/agent-view`);
    if (usePen.getState().link?.id === link.id) set({ eye, activity: eye.activity });
  } catch (err) {
    if ((err as { status?: number }).status === 404) endLocally('This link has ended. Create a new one.');
  }
}
