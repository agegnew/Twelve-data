import type {
  Bar,
  Evidence,
  InstrumentsResponse,
  Investigation,
  Policy,
  Query,
  QueryEvaluationResponse,
  SeriesIdentity,
  Snapshot,
  ViewContext,
  ViewDocument,
} from '@trace/contracts';
import { emptyView } from '@trace/contracts';
import { create } from 'zustand';
import type { NextCloseJob, NextClosePreview, PreviewJob, PreviewResult, WorkerReply, WorkerRequest } from '../analysis.worker.ts';
import { api, ApiFailure, remember, remembered, useCsrf } from '../api.ts';
import type { BarSource, ChartController } from '../chart/ChartController.ts';
import { formulaFamily, priorHighBarId } from '../components/evidenceFormat.ts';
import { SeriesStore } from './marketStore.ts';
import { indicatorsForView } from '../chart/indicatorStore.ts';
import { DEFAULT_DRAFT, draftQuery, draftWithQuery, queryDirection, queryLookback, type RuleDraft, type ScopeChoice } from './ruleModel.ts';
import { StreamClient, type StreamState } from './streamClient.ts';

export type { RuleDraft, ScopeChoice } from './ruleModel.ts';

export const DEFAULT_POLICY: Policy = { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' };
const MAX_EVIDENCE = 1000;
/** A snapshot holds at most this many bars (server MAX_SNAPSHOT_BARS). */
const MAX_SNAPSHOT_BARS = 5000;
/**
 * Bars left out at the old end when a capture would reach the 5,000-bar limit. The server keeps only its newest 5,000
 * bars, so a bar that closes while the capture is on its way evicts the oldest one, and a range that started on it no
 * longer matches (the STALE_DATA_REVISION retry sends the same range). Two bars of slack survive that.
 */
const SNAPSHOT_SLACK = 2;

/** Index of the oldest loaded bar a capture of the newest bars starts from. */
function captureFloor(loaded: number): number {
  return Math.max(0, loaded - MAX_SNAPSHOT_BARS + SNAPSHOT_SLACK);
}

/** How long one queued view write or capture request may take; after that it counts as a network failure. */
export const VIEW_WRITE_TIMEOUT_MS = 20_000;
/**
 * How long one page of a snapshot's frozen bars (up to 5,000 bars, a few MB) may take to download. A pin holds Run
 * until its bars are shown, so a stalled download must end as a network failure instead of blocking Run for good.
 */
export const SNAPSHOT_READ_TIMEOUT_MS = 30_000;

/**
 * Sends one request with its own deadline, so a stalled connection cannot hold the view queue (and every later edit)
 * or a pin.
 */
async function withDeadline<T>(send: (signal: AbortSignal) => Promise<T>, ms: number = VIEW_WRITE_TIMEOUT_MS): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException('The request took too long.', 'TimeoutError')), ms);
  try {
    return await send(ac.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Automatic retries of a request the server answered with a retryable 429 (for example "the engine is busy"). */
const BUSY_RETRIES = 2;
/** A longer Retry-After is not waited out: the person sees the server's message instead. */
const BUSY_MAX_WAIT_S = 10;

/** Retries after the server's Retry-After while the result is still wanted. Other failures are thrown at once. */
async function retryWhenBusy<T>(send: () => Promise<T>, stillWanted: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (err) {
      const wait = err instanceof ApiFailure && err.status === 429 && err.transient ? (err.retryAfterSeconds ?? 2) : null;
      if (wait === null || wait > BUSY_MAX_WAIT_S || attempt >= BUSY_RETRIES || !stillWanted()) throw err;
      await new Promise((r) => setTimeout(r, Math.max(1, wait) * 1000));
      if (!stillWanted()) throw err;
    }
  }
}

/** Which operand's source bars are shaded on the chart. */
export type OperandFocus =
  | 'previousClose'
  | 'previousSma'
  | 'currentClose'
  | 'currentSma'
  | 'baselineClose'
  | 'returnPct'
  | 'priorHigh'
  | 'inputs'
  | null;

export interface RunResult {
  runId: string;
  seriesKey: string;
  query: Query;
  scope: ScopeChoice;
  searchRange: { fromBarId: string; toBarId: string };
  phase: 'preview' | 'verifying' | 'verified' | 'failed';
  basis: 'live' | 'pinned';
  preview: PreviewResult | null;
  snapshot: Snapshot | null;
  capturedNewer: boolean;
  evaluation: QueryEvaluationResponse | null;
  evidence: Evidence[];
  error: string | null;
  parityNote: string | null;
  /** Set when a snapshot's 5,000-bar limit cut the search to the newest bars: how many were searched of how many asked. */
  searchLimit?: { searched: number; requested: number } | null;
}

export interface Pinned {
  snapshot: Snapshot;
  bars: Bar[];
  index: Map<string, number>;
}

interface WorkspaceState {
  boot: 'starting' | 'ready' | 'error';
  bootError: string | null;
  instruments: InstrumentsResponse['items'];
  seriesKey: string | null;
  /** The series a switch in progress is heading to (the person's latest choice); null when none is saving. */
  switchingTo: string | null;
  investigation: Investigation | null;
  streamState: StreamState;
  statusVersion: number;
  marketVersion: number;
  draft: RuleDraft;
  result: RunResult | null;
  selectedEvidenceId: string | null;
  focus: OperandFocus;
  atLatest: boolean;
  pinned: Pinned | null;
  pinning: boolean;
  notice: { tone: 'info' | 'error'; text: string } | null;
  loadingOlder: boolean;
}

export const useWorkspace = create<WorkspaceState>(() => ({
  boot: 'starting',
  bootError: null,
  instruments: [],
  seriesKey: null,
  switchingTo: null,
  investigation: null,
  streamState: 'connecting',
  statusVersion: 0,
  marketVersion: 0,
  draft: DEFAULT_DRAFT,
  result: null,
  selectedEvidenceId: null,
  focus: null,
  atLatest: true,
  pinned: null,
  pinning: false,
  notice: null,
  loadingOlder: false,
}));

const set = useWorkspace.setState;
const get = useWorkspace.getState;

// ------------------------------------------------------------------ non-reactive singletons
const stores = new Map<string, SeriesStore>();
let chart: ChartController | null = null;
let worker: Worker | null = null;
let runCounter = 0;
let marketTimer = 0;
/**
 * Bumped by every action that changes which bars the chart should show (pin, return to live, series switch, boot
 * restore). A snapshot download that finishes under an older ticket is dropped instead of pinning stale data.
 */
let pinTicket = 0;
/**
 * Ticket of the pin that set `pinning`, or null. A series switch supersedes a pin in progress and clears `pinning` at
 * once (Run on the new series must not wait for the old pin's requests); the old pin then never touches it again.
 */
let pinningTicket: number | null = null;
/** Start of every notice that says an action waits for a pin in progress; such a notice is cleared when the pin ends. */
export const PINNING_NOTICE = 'The view is being pinned.';
/** Shown when Run is asked for while a pin is saving. */
const PINNING_RUN_TEXT = `${PINNING_NOTICE} Run the rule again once it is pinned.`;
/** Start of the notice for a series the stream refused to open; cleared once that series opens. */
const REFUSED_SERIES_TEXT = 'This series could not be opened.';
/** Earliest time loadOlder may retry a series after a transient failure. */
const olderRetryAt = new Map<string, number>();
const OLDER_RETRY_MS = 5000;

let statusTimer = 0;
const stream = new StreamClient(
  (s) => set({ streamState: s }),
  // Status labels only need a coarse signal; coalesce bursts so a fast feed never re-renders the shell per message.
  () => {
    if (statusTimer) return;
    statusTimer = window.setTimeout(() => {
      statusTimer = 0;
      set((st) => ({ statusVersion: st.statusVersion + 1 }));
    }, 250);
  },
  // A refused subscribe for the series on screen (for example the shared credit budget for opening new series)
  // would otherwise leave the chart waiting for data with no reason given: show the server's sentence. A rate-limited
  // subscribe is asked again by the stream client after about a minute; a repeated refusal from that automatic retry
  // only refreshes a notice that is still showing, so a dismissed one does not come back every minute.
  (e) => {
    const key = get().seriesKey;
    if (!key || !e.seriesKeys.includes(key)) return;
    if (e.automatic && !get().notice?.text.startsWith(REFUSED_SERIES_TEXT)) return;
    const text = `${REFUSED_SERIES_TEXT} ${e.message}${e.retrying ? ' Trace asks again in about a minute.' : ''}`;
    set({ notice: { tone: 'error', text } });
  },
  // The refused series opened after all (a later retry or a reconnect): its notice no longer applies.
  (seriesKey) => {
    if (seriesKey === get().seriesKey && get().notice?.text.startsWith(REFUSED_SERIES_TEXT)) set({ notice: null });
  },
);

// ------------------------------------------------------------------ workspace events (for scenario / live watch)
export type WorkspaceEvent =
  | { type: 'chart-attached' }
  /** The bars the chart shows changed identity: pinned ↔ live, or another series. */
  | { type: 'source-changed' }
  | { type: 'booted'; view: ViewDocument };
const eventListeners = new Set<(e: WorkspaceEvent) => void>();

export function onWorkspaceEvent(fn: (e: WorkspaceEvent) => void): () => void {
  eventListeners.add(fn);
  return () => eventListeners.delete(fn);
}
function emit(e: WorkspaceEvent) {
  for (const fn of eventListeners) fn(e);
}

export function storeFor(seriesKey: string): SeriesStore {
  let s = stores.get(seriesKey);
  if (!s) {
    s = new SeriesStore(seriesKey);
    // React only needs a coarse, throttled signal that market data moved (for counts and labels).
    s.subscribe(() => {
      if (marketTimer) return;
      marketTimer = window.setTimeout(() => {
        marketTimer = 0;
        set((st) => ({ marketVersion: st.marketVersion + 1 }));
      }, 250);
    });
    stores.set(seriesKey, s);
  }
  return s;
}

export function activeStore(): SeriesStore | null {
  const k = get().seriesKey;
  return k ? storeFor(k) : null;
}

/** The bars the chart and the rule currently operate on: the pinned snapshot or the live series. */
export function activeSource(): (BarSource & { get(id: string): Bar | undefined }) | null {
  const pinned = get().pinned;
  if (pinned) {
    return { bars: pinned.bars, indexOf: (id) => pinned.index.get(id), get: (id) => { const i = pinned.index.get(id); return i === undefined ? undefined : pinned.bars[i]; } };
  }
  return activeStore();
}

/** Data revision of the active source: the pinned snapshot's, else the live buffer's. */
export function activeRevision(): string {
  const pinned = get().pinned;
  return pinned ? pinned.snapshot.dataRevision : (activeStore()?.revision ?? '');
}

export function seriesIdentity(): SeriesIdentity | null {
  const p = get().pinned;
  if (p) return p.snapshot.series;
  return activeStore()?.identity ?? null;
}

/** The chart controller, for modules that drive their own overlay (next-close scenario). */
export function getChart(): ChartController | null {
  return chart;
}

// ------------------------------------------------------------------ preview worker
const workerWaiters = new Map<string, (reply: WorkerReply | null) => void>();

function getWorker(): Worker {
  if (!worker) {
    const w = new Worker(new URL('../analysis.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<WorkerReply>) => {
      const waiter = workerWaiters.get(ev.data.requestId);
      if (!waiter) return;
      workerWaiters.delete(ev.data.requestId);
      waiter(ev.data);
    };
    w.onerror = () => {
      // The worker could not load or crashed: answer every waiter with "no preview" and start fresh next time.
      for (const waiter of workerWaiters.values()) waiter(null);
      workerWaiters.clear();
      w.terminate();
      if (worker === w) worker = null;
    };
    worker = w;
  }
  return worker;
}

function workerCall(req: WorkerRequest): Promise<WorkerReply | null> {
  return new Promise((resolve) => {
    workerWaiters.set(req.job.requestId, resolve);
    getWorker().postMessage(req);
  });
}

/** Local engine preview of a rule. Resolves null when the worker is unavailable; callers check requestId/revision. */
export async function previewRule(job: PreviewJob): Promise<PreviewResult | null> {
  const reply = await workerCall({ type: 'rule', job });
  return reply?.type === 'rule' ? reply.result : null;
}

/** Local engine preview of a hypothetical next close. Never touches market bars. */
export async function previewNextClose(job: NextCloseJob): Promise<NextClosePreview | null> {
  const reply = await workerCall({ type: 'next_close', job });
  return reply?.type === 'next_close' ? reply.result : null;
}

// ------------------------------------------------------------------ chart wiring
let unsubscribeFocus: (() => void) | null = null;

export function attachChart(c: ChartController | null) {
  unsubscribeFocus?.();
  unsubscribeFocus = null;
  chart = c;
  if (!c) return;
  c.onViewport = (v) => {
    if (v.atLatest !== get().atLatest) set({ atLatest: v.atLatest });
    if (v.fromIndex < 30 && !get().pinned) void loadOlder();
  };
  c.setSmaPeriod(ruleLinePeriod());
  c.setSource(activeSource());
  syncChart();
  const selected = selectedEvidence();
  if (selected) focusChartOn(selected);
  // Esc on the chart clears its overlay; the selection follows so the list and the chart never disagree.
  unsubscribeFocus = c.onFocusChange((f) => {
    if (f === null && get().selectedEvidenceId !== null) {
      set({ selectedEvidenceId: null, focus: null });
      syncChart();
    }
  });
  emit({ type: 'chart-attached' });
}

export function evidenceEndpoint(e: Evidence): string {
  return e.inputBarIds[e.inputBarIds.length - 1]!;
}

function selectedEvidence(): Evidence | null {
  const { result, selectedEvidenceId } = get();
  return result?.evidence.find((e) => e.id === selectedEvidenceId) ?? null;
}

/** The source bars behind one operand of the evidence, for shading on the chart. */
function focusBarIds(e: Evidence, focus: OperandFocus): string[] {
  const ids = e.inputBarIds;
  const n = ids.length - 1;
  if (n < 0) return [];
  if (focus === 'inputs') return ids;
  switch (formulaFamily(e.formulaId)) {
    case 'sma_cross':
      if (focus === 'previousClose') return [ids[n - 1]!];
      if (focus === 'previousSma') return ids.slice(0, n);
      if (focus === 'currentSma') return ids.slice(1);
      break;
    case 'return':
      if (focus === 'baselineClose') return [ids[0]!];
      if (focus === 'returnPct') return [ids[0]!, ids[n]!];
      break;
    case 'prior_high_break':
      if (focus === 'priorHigh') {
        const src = activeSource();
        const at = priorHighBarId(e, (id) => src?.get(id)?.high);
        return at ? [at] : ids.slice(0, n);
      }
      break;
    default:
      break;
  }
  return [ids[n]!];
}

/**
 * Period of the rule average drawn on the chart. While a crossing result for this series is shown, its own period,
 * so its markers always sit on crossings of the drawn line; an edited period waits for the next run. Else the draft's.
 */
export function ruleLinePeriod(st: Pick<WorkspaceState, 'result' | 'seriesKey' | 'draft'> = get()): number {
  const q = st.result && st.result.seriesKey === st.seriesKey ? st.result.query : null;
  return q?.kind === 'sma_cross' ? q.period : st.draft.period;
}

/** Total verified matches of a result. The evidence list can hold fewer: the server stores at most 1,000. */
export function verifiedMatchCount(r: RunResult): number {
  return r.evaluation?.summary?.matches ?? r.evidence.length;
}

/** Pushes the rule line, markers and highlights for the current result/selection to the chart. */
export function syncChart() {
  if (!chart) return;
  chart.setSmaPeriod(ruleLinePeriod());
  const { result, focus } = get();
  if (!result || result.seriesKey !== get().seriesKey) {
    chart.setMatches([], null);
    chart.setHighlight([], []);
    return;
  }
  const direction = queryDirection(result.query);
  const barIds = result.phase === 'verified' ? result.evidence.map(evidenceEndpoint) : (result.preview?.matchBarIds ?? []);
  const selected = selectedEvidence();
  chart.setMatches(barIds.map((barId) => ({ barId, direction })), selected ? evidenceEndpoint(selected) : null);
  if (!selected) return chart.setHighlight([], []);
  chart.setHighlight(selected.inputBarIds, focusBarIds(selected, focus));
}

/** Draws the evidence overlay on the chart (operand price lines, shading, event line). Scrolling is the caller's choice. */
function focusChartOn(e: Evidence) {
  chart?.focusEvidence({ ...e, endpointBarId: evidenceEndpoint(e) });
}

function clearChartFocus() {
  chart?.clearFocus();
}

// ------------------------------------------------------------------ boot
function viewFor(seriesKey: string | null, base?: ViewDocument): ViewDocument {
  return { ...(base ?? emptyView(seriesKey)), seriesKey };
}

export async function boot() {
  try {
    let inv: Investigation | null = null;
    let listing: Awaited<ReturnType<typeof api.instruments>> | null = null;
    const mem = remembered();
    if (mem) {
      // A returning visitor already has a session: load the investigation and the instrument listing together.
      useCsrf(mem.csrfToken);
      const [invR, listR] = await Promise.allSettled([api.getInvestigation(mem.investigationId), api.instruments()]);
      inv = invR.status === 'fulfilled' ? invR.value.investigation : null;
      listing = listR.status === 'fulfilled' ? listR.value : null;
    }
    let session: Awaited<ReturnType<typeof api.createSession>> | null = null;
    if (!inv) {
      session = await api.createSession();
      useCsrf(session.csrfToken);
      listing = null; // fetched again under the new session
    }
    if (!listing) listing = await api.instruments();
    const instruments = listing.items;
    const preferred = (listing as { defaultSeriesKey?: string | null }).defaultSeriesKey ?? null;
    const keys = instruments.flatMap((i) => i.seriesOptions.map((o) => o.seriesKey));
    const fallbackKey = preferred && keys.includes(preferred) ? preferred : (keys[0] ?? null);
    if (!inv) {
      inv = (await api.createInvestigation('Untitled investigation', viewFor(fallbackKey))).investigation;
      remember({ csrfToken: session!.csrfToken, investigationId: inv.id });
    }
    const seriesKey = inv.view.seriesKey && keys.includes(inv.view.seriesKey) ? inv.view.seriesKey : fallbackKey;
    if (seriesKey !== inv.view.seriesKey) {
      inv = (await api.updateInvestigation(inv.id, inv.viewRevision, { ...viewFor(seriesKey), dataMode: 'live', snapshotId: null })).investigation;
    }
    const q = inv.view.query;
    const sma = inv.view.indicators.find((i) => i.kind === 'sma');
    let draft = q ? draftWithQuery(get().draft, q) : get().draft;
    if (q?.kind !== 'sma_cross' && sma) draft = { ...draft, period: sma.period };
    set({ instruments, investigation: inv, seriesKey, draft });
    chart?.setSmaPeriod(draft.period);
    stream.start();
    if (seriesKey) stream.watch(storeFor(seriesKey));
    chart?.setSource(activeSource());
    // A saved scenario is bound to its baseline snapshot, so it reopens on exactly that frozen data.
    if ((inv.view.dataMode === 'snapshot' || inv.view.dataMode === 'scenario') && inv.view.snapshotId) {
      try {
        // The interval switcher is live from here on; a switch made during the download wins over this restore.
        await loadPinned(inv.view.snapshotId, ++pinTicket);
      } catch {
        set({ notice: { tone: 'error', text: 'The saved snapshot for this view could not be loaded. Showing live data instead.' } });
      }
    }
    set({ boot: 'ready' });
    emit({ type: 'booted', view: inv.view });
  } catch (err) {
    set({ boot: 'error', bootError: err instanceof ApiFailure ? err.message : 'Could not reach the Trace server.' });
  }
}

// ------------------------------------------------------------------ investigation edits
// Every request that carries expectedViewRevision (view PATCHes and snapshot captures) runs through one queue, one
// at a time, and reads the revision only when its turn comes. Two quick edits in this tab therefore never race each
// other, and a 409 can only come from a change made elsewhere (another tab).
let viewQueue: Promise<unknown> = Promise.resolve();

function inViewQueue<T>(step: () => Promise<T>): Promise<T> {
  const run = viewQueue.then(step, step);
  viewQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const STALE_TEXT = 'Another tab changed this investigation, so this change was not saved. Repeat it if you still want it.';

/** A new view document, or a function that builds it from the latest saved view when the write's turn comes. */
export type ViewEdit = ViewDocument | ((current: ViewDocument) => ViewDocument);

export interface ViewWriteOptions {
  staleText?: string;
  /** Checked when the write's turn comes; when it returns false nothing is sent and null is returned, without a notice. */
  guard?: () => boolean;
  /** Applies the local consequences of the saved view inside the same queue step, before any later write starts. */
  onSaved?: (inv: Investigation) => void;
}

/** One optimistic view write. Callers must already hold the queue's turn. */
async function writeView(edit: ViewEdit, opts: ViewWriteOptions): Promise<Investigation | null> {
  const inv = get().investigation;
  if (!inv || (opts.guard && !opts.guard())) return null;
  const next = typeof edit === 'function' ? edit(inv.view) : edit;
  try {
    const updated = (await withDeadline((signal) => api.updateInvestigation(inv.id, inv.viewRevision, next, signal))).investigation;
    set({ investigation: updated });
    opts.onSaved?.(updated);
    return updated;
  } catch (err) {
    if (err instanceof ApiFailure && err.code === 'STALE_VIEW_REVISION') {
      const fresh = (await withDeadline((signal) => api.getInvestigation(inv.id, signal))).investigation;
      set({ investigation: fresh, notice: { tone: 'error', text: opts.staleText ?? STALE_TEXT } });
      return null;
    }
    throw err;
  }
}

/**
 * Optimistic edit with expectedViewRevision, queued behind this tab's earlier view writes. A 409 is never merged:
 * the notice says the change was not saved, the next edit starts from the other tab's view, and null is returned so
 * the caller stops.
 */
export function patchView(edit: ViewEdit, opts: ViewWriteOptions = {}): Promise<Investigation | null> {
  return inViewQueue(() => writeView(edit, opts));
}

interface CaptureArgs {
  seriesKey: string;
  requestedDataRevision: string;
  context: ViewContext;
}

/**
 * Freezes bars into a snapshot through the view queue, so expectedViewRevision is this tab's latest. A newer data
 * revision is accepted only on the explicit retry. Resolves null, without sending, when the guard fails.
 */
function captureInQueue(args: CaptureArgs, guard?: () => boolean): Promise<{ snapshot: Snapshot; capturedNewer: boolean; investigation: Investigation } | null> {
  return inViewQueue(async () => {
    const inv = get().investigation;
    if (!inv || (guard && !guard())) return null;
    const body = { expectedViewRevision: inv.viewRevision, ...args, allowNewerRevision: false, policy: DEFAULT_POLICY, cutoffAt: null };
    try {
      return { snapshot: (await withDeadline((signal) => api.capture(inv.id, body, signal))).snapshot, capturedNewer: false, investigation: inv };
    } catch (err) {
      if (!(err instanceof ApiFailure && err.code === 'STALE_DATA_REVISION')) throw err;
      const r = await withDeadline((signal) => api.capture(inv.id, { ...body, allowNewerRevision: true }, signal));
      return { snapshot: r.snapshot, capturedNewer: r.capturedNewerRevision, investigation: inv };
    }
  });
}

// ------------------------------------------------------------------ series switching
/** The person's latest series choice while a switch is saving. */
let wantedSeriesKey: string | null = null;
let switching: Promise<void> | null = null;

/** The series the person last chose: an in-flight switch's target, else the series on screen. */
export function intendedSeriesKey(): string | null {
  return get().switchingTo ?? get().seriesKey;
}

function applySeries(seriesKey: string) {
  const prev = get().seriesKey;
  pinTicket++;
  // A pin still saving on the previous series is superseded: it stops at its next step, and Run is free at once.
  pinningTicket = null;
  if (prev && prev !== seriesKey) stream.unwatch(prev);
  set({ seriesKey, result: null, selectedEvidenceId: null, focus: null, pinned: null, pinning: false, atLatest: true, notice: null });
  stream.watch(storeFor(seriesKey));
  clearChartFocus();
  chart?.setSource(activeSource());
  syncChart();
  emit({ type: 'source-changed' });
}

async function runSwitches(): Promise<void> {
  try {
    for (;;) {
      const target = wantedSeriesKey;
      if (!target || target === get().seriesKey) return;
      const carryOn = await inViewQueue(async () => {
        if (wantedSeriesKey !== target) return true; // a newer choice arrived before this one was sent
        const updated = await writeView(
          (view) => ({ ...view, seriesKey: target, dataMode: 'live', snapshotId: null, scenarioEvaluationId: null, selectedEvidenceIds: [], query: null }),
          { onSaved: () => applySeries(target) },
        );
        return updated !== null;
      });
      if (!carryOn) return; // another tab changed the view: its notice is showing; stop here
    }
  } finally {
    wantedSeriesKey = null;
    switching = null;
    set({ switchingTo: null });
  }
}

/**
 * Switches the chart to another series. Choices made while a switch is saving are not raced: the latest one is
 * applied when the current write finishes, so two quick key presses end on the second choice.
 */
export function selectSeries(seriesKey: string): Promise<void> {
  wantedSeriesKey = seriesKey;
  if (switching) {
    set({ switchingTo: seriesKey });
    return switching;
  }
  if (seriesKey === get().seriesKey || !get().investigation) {
    wantedSeriesKey = null;
    return Promise.resolve();
  }
  set({ switchingTo: seriesKey });
  switching = runSwitches();
  return switching;
}

export function setDraft(patch: Partial<RuleDraft>) {
  set({ draft: { ...get().draft, ...patch } });
  // While a crossing result is shown the line keeps its period (see ruleLinePeriod); the edit applies on the next run.
  chart?.setSmaPeriod(ruleLinePeriod());
}

// ------------------------------------------------------------------ run a rule
function rangeIds(source: BarSource, from: number, to: number) {
  return { fromBarId: source.bars[from]!.id, toBarId: source.bars[to]!.id };
}

/** Keeps a visible index range inside [floor, ∞); null when it lies entirely before floor. */
function clampFrom(r: { from: number; to: number } | null, floor: number): { from: number; to: number } | null {
  if (!r || r.to < floor) return null;
  return { from: Math.max(r.from, floor), to: r.to };
}

/**
 * Compares the instant preview with the verified result. The verified total is the server's summary count: its
 * evidence list stops at 1,000 stored matches, so when it is partial only the listed endpoints are checked against
 * the preview, never the list's length.
 */
export function parityNoteFor(r: RunResult): string | null {
  if (r.phase !== 'verified' || !r.preview || r.capturedNewer) return null;
  const preview = new Set(r.preview.matchBarIds);
  const listed = new Set(r.evidence.map(evidenceEndpoint));
  const total = Math.max(verifiedMatchCount(r), listed.size);
  const listedAgree = [...listed].every((x) => preview.has(x));
  const same = preview.size === total && listedAgree && (total > listed.size || [...preview].every((x) => listed.has(x)));
  return same ? null : `The instant preview found ${preview.size} and the verified check found ${total}. Showing the verified result.`;
}

/**
 * Runs the draft rule: an instant worker preview on exactly the bars in view, then a snapshot capture of that data
 * revision and the server-authoritative evaluation bound to it. Resolves with the final result while it is still
 * the current run, else null.
 */
export async function runRule(opts: { scope?: ScopeChoice } = {}): Promise<RunResult | null> {
  const st = get();
  const source = activeSource();
  const inv = st.investigation;
  const seriesKey = st.seriesKey;
  const identity = seriesIdentity();
  if (!source || !inv || !seriesKey || !identity || source.bars.length === 0) return null;
  if (st.pinning) {
    // A run decides between the live series and the pinned snapshot when it starts. While a pin is saving neither is
    // settled, and the run's live view write would land after the pin's and silently undo it.
    set({ notice: { tone: 'info', text: PINNING_RUN_TEXT } });
    return null;
  }

  const query = draftQuery(st.draft);
  const scope = opts.scope ?? st.draft.scope;
  const lookback = queryLookback(query);
  const pinned = st.pinned;
  const n = source.bars.length;
  const visible = chart?.visibleIndexRange() ?? null;
  const askedFrom = scope === 'visible' && visible ? visible.from : 0;
  const to = scope === 'visible' && visible ? visible.to : n - 1;
  // A live run is frozen into a snapshot first. A snapshot holds at most 5,000 bars including warm-up, and the server
  // keeps only the newest 5,000, so older loaded bars cannot be searched. A pinned snapshot is already within that.
  const floor = pinned ? 0 : captureFloor(n);
  const from = floor > 0 ? Math.max(askedFrom, floor + lookback) : askedFrom;
  if (from > to) {
    set({ notice: { tone: 'error', text: 'These bars are older than the newest bars a snapshot can hold (5,000 at most). Scroll closer to the latest bars, then run again.' } });
    return null;
  }
  const warmFrom = Math.max(floor, from - lookback);
  const searchRange = rangeIds(source, from, to);
  const shown = clampFrom(visible, floor);
  const context: ViewContext = {
    visibleRange: shown ? rangeIds(source, shown.from, shown.to) : null,
    selectedRange: null,
    searchRange,
    warmupRange: warmFrom < from ? rangeIds(source, warmFrom, from - 1) : null,
  };
  const searchLimit = from > askedFrom ? { searched: to - from + 1, requested: to - askedFrom + 1 } : null;
  const runId = `run_${++runCounter}_${Date.now().toString(36)}`;
  const revision = activeRevision();
  const bars = source.bars.slice(warmFrom, to + 1);

  set({
    result: { runId, seriesKey, query, scope, searchRange, phase: 'preview', basis: pinned ? 'pinned' : 'live', preview: null, snapshot: pinned?.snapshot ?? null, capturedNewer: false, evaluation: null, evidence: [], error: null, parityNote: null, searchLimit },
    selectedEvidenceId: null,
    focus: null,
    notice: null,
  });
  clearChartFocus();
  syncChart();

  const stillCurrent = () => get().result?.runId === runId;
  const update = (patch: Partial<RunResult>) => {
    const r = get().result;
    if (r && r.runId === runId) set({ result: { ...r, ...patch } });
  };

  // 1. Instant local preview with the shared engine, on exactly the bars and revision captured below.
  const job: PreviewJob = { requestId: runId, dataRevision: revision, bars, query, scope: { fromIndex: from - warmFrom, toIndex: to - warmFrom }, policy: DEFAULT_POLICY, unit: identity.currency };
  void previewRule(job).then((preview) => {
    const r = get().result;
    if (!preview || !r || r.runId !== runId) return; // superseded preview
    const next = { ...r, preview };
    set({ result: { ...next, parityNote: parityNoteFor(next) } });
    syncChart();
  });

  try {
    update({ phase: 'verifying' });
    let snapshot = pinned?.snapshot ?? null;
    let capturedNewer = false;
    if (!pinned) {
      // 2. Record the applied rule, then freeze exactly the data revision the preview used.
      // The rule's SMA first, then the indicators shown on the chart (the view keeps at most 5).
      const indicators = [{ kind: 'sma' as const, period: st.draft.period }, ...indicatorsForView().filter((i) => !(i.kind === 'sma' && i.period === st.draft.period))].slice(0, 5);
      const updated = await patchView(
        (view) => ({ ...view, seriesKey, query, context, indicators, dataMode: 'live', snapshotId: null, scenarioEvaluationId: null, selectedEvidenceIds: [] }),
        { guard: () => stillCurrent() && get().seriesKey === seriesKey },
      );
      if (!updated || !stillCurrent()) {
        update({ phase: 'failed', error: 'The investigation changed before this rule could be applied.' });
        return null;
      }
      const captured = await captureInQueue({ seriesKey, requestedDataRevision: revision, context }, () => stillCurrent() && get().seriesKey === seriesKey);
      if (!captured) return null;
      snapshot = captured.snapshot;
      capturedNewer = captured.capturedNewer;
    }
    if (!snapshot || !stillCurrent()) return null;
    update({ snapshot, capturedNewer });

    // 3. Server-authoritative evaluation bound to the snapshot; page through all stored evidence. A busy engine
    // (retryable 429) is waited out briefly; a cap or a storage limit fails at once with the server's sentence.
    const frozen = snapshot;
    let evaluation = await retryWhenBusy(
      // Bounded like every other step of a Run, so a stalled request ends as a failed run instead of 'Checking…' forever.
      () => withDeadline((signal) => api.evaluate(frozen.id, { kind: 'query', query, scope: searchRange, barPolicy: DEFAULT_POLICY.barPolicy, gapPolicy: DEFAULT_POLICY.gapPolicy, limit: 200 }, signal), SNAPSHOT_READ_TIMEOUT_MS),
      stillCurrent,
    );
    const evidence = [...evaluation.evidence];
    let cursor = evaluation.nextCursor;
    while (cursor && evidence.length < MAX_EVIDENCE && stillCurrent()) {
      const at = cursor;
      const page = await retryWhenBusy(() => withDeadline((signal) => api.evaluation(evaluation.evaluationId, at, signal), SNAPSHOT_READ_TIMEOUT_MS), stillCurrent);
      evidence.push(...page.evidence);
      cursor = page.nextCursor;
    }
    if (!stillCurrent()) return null;
    evaluation = { ...evaluation, nextCursor: cursor };

    const verified: RunResult = { ...get().result!, phase: 'verified', evaluation, evidence };
    const final = { ...verified, parityNote: parityNoteFor(verified) };
    const lastMatch = evidence[evidence.length - 1] ?? null;
    set({ result: final, selectedEvidenceId: lastMatch?.id ?? null, focus: null });
    syncChart();
    if (lastMatch) {
      chart?.scrollToBar(evidenceEndpoint(lastMatch));
      focusChartOn(lastMatch);
    }
    return final;
  } catch (err) {
    if (!stillCurrent()) return null;
    update({ phase: 'failed', error: err instanceof ApiFailure && err.status ? err.message : 'The server could not be reached. The preview above is unverified.' });
    return null;
  }
}

/** Selects one evidence item (null clears) and focuses it on the chart. */
export function selectEvidence(id: string | null, opts: { scroll?: boolean } = {}) {
  set({ selectedEvidenceId: id, focus: null });
  syncChart();
  const e = selectedEvidence();
  if (!e) {
    clearChartFocus();
    return;
  }
  if (opts.scroll !== false) chart?.scrollToBar(evidenceEndpoint(e));
  focusChartOn(e);
}

/** Clears the selection and the chart overlay (Esc). */
export function clearEvidenceSelection() {
  if (get().selectedEvidenceId === null) return clearChartFocus();
  selectEvidence(null);
}

export function stepEvidence(delta: 1 | -1) {
  const r = get().result;
  if (!r?.evidence.length) return;
  const i = r.evidence.findIndex((e) => e.id === get().selectedEvidenceId);
  const next = r.evidence[Math.min(r.evidence.length - 1, Math.max(0, (i < 0 ? r.evidence.length : i) + delta))];
  if (next) selectEvidence(next.id);
}

export function focusOperand(f: OperandFocus) {
  set({ focus: get().focus === f ? null : f });
  syncChart();
}

// ------------------------------------------------------------------ snapshots (pin view)
/**
 * Downloads a snapshot's frozen bars and shows them. Lands only while it is still wanted: the ticket is current, the
 * chart is still on the snapshot's series and the saved view still points at this snapshot. Returns whether it landed.
 * Each page has its own deadline, so a stalled download fails as a network error instead of waiting for ever.
 */
async function loadPinned(snapshotId: string, ticket: number, view: { keepViewport?: boolean } = {}): Promise<boolean> {
  const bars: Bar[] = [];
  const page = (cursor?: string) => withDeadline((signal) => api.snapshot(snapshotId, cursor, signal), SNAPSHOT_READ_TIMEOUT_MS);
  let res = await page();
  bars.push(...res.bars);
  while (res.nextCursor && ticket === pinTicket) {
    res = await page(res.nextCursor);
    bars.push(...res.bars);
  }
  const st = get();
  if (ticket !== pinTicket || res.nextCursor || st.seriesKey !== res.snapshot.series.seriesKey || st.investigation?.view.snapshotId !== snapshotId) return false;
  set({ pinned: { snapshot: res.snapshot, bars, index: new Map(bars.map((b, i) => [b.id, i])) } });
  // Pinning keeps the bars on screen where they are; a restored snapshot opens on the range it was pinned with.
  chart?.setSource(activeSource(), view.keepViewport ? { keep: true } : { range: res.snapshot.context.visibleRange });
  syncChart();
  emit({ type: 'source-changed' });
  return true;
}

/** Freezes the loaded data (the newest 5,000 bars at most) into an immutable snapshot and shows it instead of the moving live series. */
export async function pinView() {
  const st = get();
  const store = activeStore();
  const seriesKey = st.seriesKey;
  if (!store || !st.investigation || !seriesKey || store.bars.length === 0 || st.pinning || st.pinned) return;
  const ticket = ++pinTicket;
  // A series switch or "Return to live" made meanwhile wins: this pin then stops without touching the view.
  const current = () => ticket === pinTicket && get().seriesKey === seriesKey && !get().pinned;
  pinningTicket = ticket;
  set({ pinning: true, notice: null });
  try {
    const n = store.bars.length;
    const first = captureFloor(n);
    const all = rangeIds(store, first, n - 1);
    const shown = clampFrom(chart?.visibleIndexRange() ?? null, first);
    const context: ViewContext = { visibleRange: shown ? rangeIds(store, shown.from, shown.to) : all, selectedRange: null, searchRange: all, warmupRange: null };
    const captured = await captureInQueue({ seriesKey, requestedDataRevision: store.revision ?? '', context }, current);
    if (!captured || !current()) return;
    const snapshotId = captured.snapshot.id;
    const updated = await patchView((view) => ({ ...view, seriesKey, dataMode: 'snapshot', snapshotId, scenarioEvaluationId: null }), { guard: current });
    if (!updated || !current()) return;
    await loadPinned(snapshotId, ticket, { keepViewport: true });
  } catch (err) {
    if (ticket !== pinTicket) return;
    set({ notice: { tone: 'error', text: err instanceof ApiFailure && err.status ? `Could not pin this view: ${err.message}` : 'Could not pin this view: the server could not be reached.' } });
  } finally {
    // Only the pin that set `pinning` clears it: a superseded pin already gave it up, and a newer pin may own it now.
    if (pinningTicket === ticket) {
      pinningTicket = null;
      set({ pinning: false, ...(get().notice?.text.startsWith(PINNING_NOTICE) ? { notice: null } : {}) });
    }
  }
}

/** Shows the live series again. The bars on screen stay in place unless the view was following the latest bar. */
export async function returnToLive() {
  const st = get();
  const seriesKey = st.seriesKey;
  if (!st.investigation || !seriesKey) return;
  try {
    await patchView((view) => ({ ...view, seriesKey, dataMode: 'live', snapshotId: null, scenarioEvaluationId: null }), {
      guard: () => get().seriesKey === seriesKey && get().pinned !== null,
      onSaved: () => {
        pinTicket++;
        set({ pinned: null });
        chart?.setSource(activeSource(), { keep: true });
        syncChart();
        emit({ type: 'source-changed' });
      },
    });
  } catch (err) {
    set({ notice: { tone: 'error', text: err instanceof ApiFailure && err.status ? `Could not return to live: ${err.message}` : 'Could not return to live: the server could not be reached.' } });
  }
}

export function returnToLatest() {
  chart?.returnToLatest();
}

// ------------------------------------------------------------------ older history
/**
 * True for failures that will repeat on every retry: the server no longer holds bars before our oldest one, a 429
 * the server marks not retryable (a per-session cap), or an upstream refusal it marks not retryable (the symbol is not
 * available with this Twelve Data key).
 */
function permanentFailure(err: unknown): boolean {
  if (!(err instanceof ApiFailure)) return false;
  if (err.code === 'UPSTREAM_UNAVAILABLE' && err.body?.error.retryable === false) return true;
  return err.status >= 400 && err.status < 500 && !err.transient;
}

export async function loadOlder() {
  const store = activeStore();
  if (!store || get().loadingOlder || store.historyExhausted || store.bars.length === 0) return;
  if ((olderRetryAt.get(store.seriesKey) ?? 0) > Date.now()) return;
  set({ loadingOlder: true });
  try {
    const res = await api.series(store.seriesKey, store.bars[0]!.id, 500);
    const added = store.prepend(res.bars);
    if (added === 0 || res.coverageReasons.includes('HISTORY_LIMIT_REACHED')) store.historyExhausted = true;
    olderRetryAt.delete(store.seriesKey);
  } catch (err) {
    // A rate limit says which limit applies in the server's own words; other failures stay quiet.
    if (err instanceof ApiFailure && err.status === 429) set({ notice: { tone: 'info', text: `Older bars were not loaded. ${err.message}` } });
    // Stop asking for history the server cannot give; after a transient failure wait (at least the server's
    // Retry-After) before the next edge scroll retries.
    if (permanentFailure(err)) store.historyExhausted = true;
    else olderRetryAt.set(store.seriesKey, Date.now() + Math.max(OLDER_RETRY_MS, (err instanceof ApiFailure ? (err.retryAfterSeconds ?? 0) : 0) * 1000));
  } finally {
    set({ loadingOlder: false });
  }
}

export function dismissNotice() {
  set({ notice: null });
}

// ------------------------------------------------------------------ snapshot capture shared by agent and scenario
/**
 * Freezes the most recent loaded bars (at most 5,000) of the live series. The view stays live; nothing on screen
 * changes. A newer data revision is accepted only on the explicit retry.
 */
export async function captureLoaded(): Promise<{ snapshot: Snapshot; investigation: Investigation; firstIndex: number }> {
  const st = get();
  const seriesKey = st.seriesKey;
  const store = activeStore();
  if (!st.investigation || !seriesKey || !store || store.bars.length === 0) throw new ApiFailure(0, null);
  const from = captureFloor(store.bars.length);
  const all = rangeIds(store, from, store.bars.length - 1);
  const visible = chart?.visibleIndexRange() ?? null;
  const context: ViewContext = {
    visibleRange: visible && visible.from >= from ? rangeIds(store, visible.from, visible.to) : all,
    selectedRange: null,
    searchRange: all,
    warmupRange: null,
  };
  const captured = await captureInQueue({ seriesKey, requestedDataRevision: store.revision ?? '', context });
  if (!captured) throw new ApiFailure(0, null);
  // The revision the capture was checked against, so an agent turn binds to the view the snapshot belongs to.
  return { snapshot: captured.snapshot, investigation: captured.investigation, firstIndex: from };
}

// ------------------------------------------------------------------ agent integration (used by the Ask Trace panel)
export interface AgentBinding {
  investigationId: string;
  viewRevision: number;
  snapshot: Snapshot;
}

/**
 * The frozen data an agent turn is bound to: the pinned snapshot, else the snapshot of the latest verified run on
 * this series, else a fresh capture of the loaded bars (the view stays live; nothing on screen changes).
 */
export async function ensureAgentSnapshot(): Promise<AgentBinding> {
  const st = get();
  const inv = st.investigation;
  if (!inv || !st.seriesKey) throw new ApiFailure(0, null);
  if (st.pinned) return { investigationId: inv.id, viewRevision: inv.viewRevision, snapshot: st.pinned.snapshot };
  const r = st.result;
  if (r && r.phase === 'verified' && r.snapshot && r.seriesKey === st.seriesKey && r.snapshot.viewRevision <= inv.viewRevision) {
    return { investigationId: inv.id, viewRevision: inv.viewRevision, snapshot: r.snapshot };
  }
  // A capture made in the last few seconds for the same view is reused (and one in flight is shared), so a voice
  // question can start its capture while the person is still talking.
  const hit = agentCapture;
  if (hit && hit.seriesKey === st.seriesKey && hit.binding.investigationId === inv.id && (hit.pending || (hit.binding.viewRevision === inv.viewRevision && Date.now() - hit.at < AGENT_SNAPSHOT_REUSE_MS))) {
    return hit.pending ?? hit.binding;
  }
  const entry: AgentCapture = { seriesKey: st.seriesKey, at: Date.now(), binding: { investigationId: inv.id, viewRevision: inv.viewRevision, snapshot: null as unknown as Snapshot }, pending: null };
  entry.pending = captureLoaded().then(
    ({ snapshot, investigation }) => {
      entry.binding = { investigationId: investigation.id, viewRevision: investigation.viewRevision, snapshot };
      entry.at = Date.now();
      entry.pending = null;
      return entry.binding;
    },
    (err: unknown) => {
      if (agentCapture === entry) agentCapture = null;
      throw err;
    },
  );
  agentCapture = entry;
  return entry.pending;
}

const AGENT_SNAPSHOT_REUSE_MS = 15_000;
type AgentCapture = { seriesKey: string; at: number; binding: AgentBinding; pending: Promise<AgentBinding> | null };
let agentCapture: AgentCapture | null = null;

/** Starts (or reuses) the agent's snapshot early; failures surface later when the question is asked. */
export function warmAgentSnapshot(): void {
  ensureAgentSnapshot().catch(() => undefined);
}

/** Shows a stored evaluation (e.g. one an agent ran) as the current verified result, with markers on the chart. */
export async function showEvaluation(evaluationId: string, query: Query, snapshot: Snapshot): Promise<boolean> {
  if (snapshot.series.seriesKey !== get().seriesKey) {
    set({ notice: { tone: 'info', text: `That result is for ${snapshot.series.symbol} ${snapshot.series.interval}. Switch to it to see it on the chart.` } });
    return false;
  }
  const runId = `run_${++runCounter}_${Date.now().toString(36)}`;
  // Claim the run slot first so a rule started meanwhile is not overwritten by this older request, and vice versa.
  const claimed = runCounter;
  let evaluation = await api.evaluation(evaluationId);
  const evidence = [...evaluation.evidence];
  let cursor = evaluation.nextCursor;
  while (cursor && evidence.length < MAX_EVIDENCE && runCounter === claimed) {
    const page = await api.evaluation(evaluationId, cursor);
    evidence.push(...page.evidence);
    cursor = page.nextCursor;
  }
  if (runCounter !== claimed || snapshot.series.seriesKey !== get().seriesKey) return false;
  evaluation = { ...evaluation, nextCursor: cursor };
  const searchRange = snapshot.context.searchRange ?? { fromBarId: snapshot.context.visibleRange?.fromBarId ?? '', toBarId: snapshot.context.visibleRange?.toBarId ?? '' };
  const last = evidence[evidence.length - 1] ?? null;
  set({
    result: { runId, seriesKey: snapshot.series.seriesKey, query, scope: 'loaded', searchRange, phase: 'verified', basis: get().pinned ? 'pinned' : 'live', preview: null, snapshot, capturedNewer: false, evaluation, evidence, error: null, parityNote: null },
    selectedEvidenceId: last?.id ?? null,
    focus: null,
    draft: draftWithQuery(get().draft, query),
  });
  syncChart();
  if (last) {
    chart?.scrollToBar(evidenceEndpoint(last));
    focusChartOn(last);
  } else clearChartFocus();
  return true;
}

/** Selects evidence that belongs to the current result; returns false when it is not part of it. */
export function selectEvidenceById(id: string): boolean {
  const r = get().result;
  if (!r?.evidence.some((e) => e.id === id)) return false;
  selectEvidence(id);
  return true;
}

/** Same as selectEvidenceById: selects the evidence, scrolls to it and draws its operands on the chart. */
export const focusEvidenceOnChart = selectEvidenceById;

export type FocusBarsOutcome = 'shown' | 'other_series' | 'not_on_chart';

/**
 * Highlights the given bars (e.g. an agent fact chip's barIds) and scrolls the last one into view. Any evidence
 * overlay is cleared first so the chart shows one thing at a time. Nothing changes when the bars belong to another
 * series or are not on the chart; the outcome says which, so the caller can tell the person.
 */
export function focusBars(barIds: string[], seriesKey?: string): FocusBarsOutcome {
  if (seriesKey && seriesKey !== get().seriesKey) return 'other_series';
  const src = activeSource();
  const present = barIds.filter((id) => src?.indexOf(id) !== undefined);
  if (!present.length) return 'not_on_chart';
  clearEvidenceSelection();
  chart?.setHighlight(present, present.slice(-1));
  chart?.scrollToBar(present[present.length - 1]!);
  return 'shown';
}
