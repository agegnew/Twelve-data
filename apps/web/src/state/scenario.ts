// F09 "Test the next close": a hypothetical close for the bar after an anchor. The preview runs in the worker on
// every edit; saving stores an immutable server evaluation and points the view at it. The hypothetical price is only
// ever an input to that calculation: it never enters the market store, bars, markers or snapshots.
import type { Bar, NextCloseEvaluationResponse, Snapshot } from '@trace/contracts';
import { parseDecimal } from '@trace/engine';
import { create } from 'zustand';
import type { NextClosePreview } from '../analysis.worker.ts';
import { api, ApiFailure } from '../api.ts';
import { decimalsOf, normalizePrice, priceFromChart, stepFor, stepPrice } from './priceInput.ts';
import {
  activeRevision,
  activeSource,
  activeStore,
  captureLoaded,
  DEFAULT_POLICY,
  evidenceEndpoint,
  getChart,
  onWorkspaceEvent,
  patchView,
  previewNextClose,
  ruleLinePeriod,
  setDraft,
  useWorkspace,
} from './workspace.ts';

export type AnchorKind = 'last_completed' | 'selected' | 'restored';

interface ScenarioState {
  open: boolean;
  anchorBarId: string | null;
  anchorKind: AnchorKind;
  /** Exactly what the person typed; validated on use. */
  assumedText: string;
  preview: NextClosePreview | null;
  saving: boolean;
  exiting: boolean;
  verified: NextCloseEvaluationResponse | null;
  error: string | null;
}

const CLOSED: ScenarioState = {
  open: false,
  anchorBarId: null,
  anchorKind: 'last_completed',
  assumedText: '',
  preview: null,
  saving: false,
  exiting: false,
  verified: null,
  error: null,
};

export const useScenario = create<ScenarioState>(() => CLOSED);
const set = useScenario.setState;
const get = useScenario.getState;

export const STALE_VIEW_TEXT = 'The view changed. Review the latest.';

let previewSeq = 0;
let opSeq = 0;

// ------------------------------------------------------------------ anchors
export function isCompleted(bar: Bar | undefined): boolean {
  return !!bar && bar.quality.phase === 'interval_ended' && bar.quality.reconciliation === 'provider_reconciled';
}

export function lastCompletedBarId(): string | null {
  const bars = activeSource()?.bars ?? [];
  for (let i = bars.length - 1; i >= 0; i--) if (isCompleted(bars[i])) return bars[i]!.id;
  return null;
}

/** Endpoint of the selected evidence when that bar is completed, else null. */
export function selectedCompletedBarId(): string | null {
  const { result, selectedEvidenceId } = useWorkspace.getState();
  const e = result?.evidence.find((x) => x.id === selectedEvidenceId);
  if (!e) return null;
  const id = evidenceEndpoint(e);
  return isCompleted(activeSource()?.get(id)) ? id : null;
}

export function anchorBar(): Bar | undefined {
  const id = get().anchorBarId;
  return id ? activeSource()?.get(id) : undefined;
}

/** The period of the average drawn on the chart, so the scenario is tested against the line the person sees. */
export function currentPeriod(): number {
  return ruleLinePeriod();
}

// ------------------------------------------------------------------ preview + chart overlay
function requestPreview() {
  const s = get();
  const seq = ++previewSeq;
  const assumed = normalizePrice(s.assumedText);
  const source = activeSource();
  const idx = s.anchorBarId ? source?.indexOf(s.anchorBarId) : undefined;
  if (!s.open || !assumed || !source || idx === undefined) {
    set({ preview: null });
    syncOverlay();
    return;
  }
  const period = currentPeriod();
  const start = Math.max(0, idx - period + 1);
  void previewNextClose({
    requestId: `nc_${seq}`,
    dataRevision: activeRevision(),
    bars: source.bars.slice(start, idx + 1),
    anchorIndex: idx - start,
    period,
    assumedNextClose: assumed,
    gapPolicy: DEFAULT_POLICY.gapPolicy,
  }).then((p) => {
    // Only the latest request may land: a slow reply for an older keystroke is dropped.
    if (!p || seq !== previewSeq || !get().open) return;
    set({ preview: p });
    syncOverlay();
  });
}

function onDrag(price: number) {
  const close = anchorBar()?.close;
  const text = priceFromChart(price, close ? decimalsOf(close) : 2);
  if (text) setAssumedText(text);
}

function syncOverlay() {
  const chart = getChart();
  if (!chart) return;
  const s = get();
  if (!s.open || !s.anchorBarId) {
    chart.setScenario(null);
    chart.onScenarioDrag(null);
    return;
  }
  const sc = s.preview?.scenario;
  const assumed = normalizePrice(s.assumedText);
  const position = sc && (sc.positionVsSma === 'above' || sc.positionVsSma === 'at' || sc.positionVsSma === 'below') ? sc.positionVsSma : null;
  // Numbers here are chart coordinates only; the panel shows the exact strings.
  chart.setScenario({ anchorBarId: s.anchorBarId, boundary: sc?.boundary ? Number(sc.boundary) : null, assumed: assumed ? Number(assumed) : null, position });
  chart.onScenarioDrag(onDrag);
}

// ------------------------------------------------------------------ actions
export function openScenario(kind: AnchorKind = selectedCompletedBarId() ? 'selected' : 'last_completed') {
  const anchorBarId = kind === 'selected' ? selectedCompletedBarId() : lastCompletedBarId();
  const close = anchorBarId ? activeSource()?.get(anchorBarId)?.close : undefined;
  opSeq++;
  set({
    ...CLOSED,
    open: true,
    anchorBarId,
    anchorKind: kind,
    assumedText: close ?? '',
    error: anchorBarId ? null : 'There is no completed bar to test yet.',
  });
  requestPreview();
}

/** Moves the anchor (keeps the panel open, resets the price to the new anchor's close). */
export function moveAnchor(kind: 'selected' | 'last_completed') {
  openScenario(kind);
}

export function setAssumedText(text: string) {
  set({ assumedText: text, error: null });
  requestPreview();
}

export function stepAssumed(direction: 1 | -1, multiple = 1) {
  const s = get();
  const close = anchorBar()?.close;
  const current = normalizePrice(s.assumedText) ?? close;
  if (!current || !close) return;
  const next = stepPrice(current, stepFor(close), direction, multiple, decimalsOf(close));
  if (next) setAssumedText(next);
}

export function resetAssumed() {
  const close = anchorBar()?.close;
  if (close) setAssumedText(close);
}

function saveErrorText(err: unknown): string {
  if (err instanceof ApiFailure) {
    if (err.code === 'FEATURE_NOT_ENABLED') return 'This server does not save scenarios yet. The preview above is still exact.';
    if (err.code === 'STALE_VIEW_REVISION') return STALE_VIEW_TEXT;
    if (err.status === 0) return 'The server could not be reached. The preview above is unverified.';
    return err.message;
  }
  return err instanceof Error ? err.message : 'Could not save this scenario.';
}

/** The frozen data the scenario is bound to: the pinned snapshot, else a fresh capture that contains the anchor. */
async function baselineSnapshot(anchorBarId: string): Promise<Snapshot> {
  const pinned = useWorkspace.getState().pinned;
  if (pinned) return pinned.snapshot;
  const store = activeStore();
  const idx = store?.indexOf(anchorBarId);
  if (!store || idx === undefined) throw new Error('The anchor bar is no longer loaded.');
  const { snapshot, firstIndex } = await captureLoaded();
  if (idx < firstIndex) throw new Error('The anchor bar is older than the newest bars a snapshot can hold (5,000 at most). Pin a view that includes it.');
  return snapshot;
}

/** Freezes the data, has the server evaluate the scenario, then points the view at that immutable evaluation. */
export async function saveScenario() {
  const s = get();
  const assumed = normalizePrice(s.assumedText);
  if (!s.open || !s.anchorBarId || !assumed || s.saving || s.exiting) return;
  const anchorBarId = s.anchorBarId;
  const period = currentPeriod();
  const op = ++opSeq;
  const current = () => op === opSeq && get().open && get().anchorBarId === anchorBarId;
  set({ saving: true, error: null });
  try {
    const snapshot = await baselineSnapshot(anchorBarId);
    if (!current()) return;
    const res = await api.evaluateNextClose(snapshot.id, {
      kind: 'next_close',
      anchorBarId,
      period,
      assumedNextClose: assumed,
      barPolicy: 'ended_provider_reconciled',
      gapPolicy: DEFAULT_POLICY.gapPolicy,
    });
    if (!current()) return;
    set({ verified: res });
    const seriesKey = useWorkspace.getState().seriesKey;
    if (!useWorkspace.getState().investigation || !seriesKey) return;
    try {
      // Built from the latest saved view when its turn comes, so an earlier edit from this tab is never overwritten.
      const updated = await patchView((view) => ({ ...view, seriesKey, dataMode: 'scenario', snapshotId: res.snapshotId, scenarioEvaluationId: res.evaluationId }), {
        staleText: STALE_VIEW_TEXT,
        guard: () => current() && useWorkspace.getState().seriesKey === seriesKey,
      });
      if (!updated && current() && useWorkspace.getState().seriesKey === seriesKey) set({ error: STALE_VIEW_TEXT });
    } catch (err) {
      // The immutable evaluation exists; only attaching it to the view failed. Say exactly that.
      if (!current()) return;
      const why = err instanceof ApiFailure && err.code === 'FEATURE_NOT_ENABLED' ? 'this server cannot attach scenarios to a view yet' : saveErrorText(err).replace(/\.$/, '');
      set({ error: `The verified result above is stored, but it was not saved to this investigation: ${why}.` });
    }
  } catch (err) {
    if (current()) set({ error: saveErrorText(err) });
  } finally {
    if (op === opSeq) set({ saving: false });
  }
}

function closeLocal() {
  opSeq++;
  previewSeq++;
  set(CLOSED);
  syncOverlay();
}

/** Clears the overlay and, if the view references a scenario, points it back at the data it came from. */
export async function exitScenario() {
  const ws = useWorkspace.getState();
  const inv = ws.investigation;
  if (inv && inv.view.dataMode === 'scenario') {
    set({ exiting: true, error: null });
    try {
      // A 409 is not merged: patchView keeps the other tab's view and shows the notice; the overlay closes either way.
      // The back-pointer is decided when the write's turn comes, from what the chart shows then.
      await patchView(
        (view) => {
          const now = useWorkspace.getState();
          return { ...view, seriesKey: now.seriesKey, dataMode: now.pinned ? 'snapshot' : 'live', snapshotId: now.pinned ? now.pinned.snapshot.id : null, scenarioEvaluationId: null };
        },
        { staleText: STALE_VIEW_TEXT, guard: () => useWorkspace.getState().investigation?.view.dataMode === 'scenario' },
      );
    } catch (err) {
      useWorkspace.setState({ notice: { tone: 'error', text: `The scenario was closed here, but the saved view could not be updated: ${saveErrorText(err)}` } });
    }
  }
  closeLocal();
}

/** Re-opens a saved scenario from its stored evaluation (after a reload). Fails quietly: the view stays as it is. */
async function restore(evaluationId: string) {
  try {
    const res = await api.nextCloseEvaluation(evaluationId);
    if (res.operation !== 'next_close') return;
    const sc = res.scenario;
    setDraft({ family: 'sma_cross', period: sc.period });
    opSeq++;
    set({ ...CLOSED, open: true, anchorBarId: sc.anchorBarId, anchorKind: 'restored', assumedText: sc.assumedNextClose, verified: res });
    requestPreview();
  } catch {
    // Older servers or a deleted evaluation: nothing to restore.
  }
}

// ------------------------------------------------------------------ derived comparisons
/** True when the verified evaluation was made for exactly the inputs on screen now. */
export function verifiedMatchesInputs(s: ScenarioState, period: number): boolean {
  const v = s.verified?.scenario;
  const assumed = parseDecimal(normalizePrice(s.assumedText));
  const saved = parseDecimal(v?.assumedNextClose);
  return !!v && v.anchorBarId === s.anchorBarId && v.period === period && assumed !== null && saved !== null && assumed.eq(saved);
}

/** Exact agreement of the server result and the worker preview on every decided field. */
export function previewAgrees(s: ScenarioState): boolean {
  const a = s.verified?.scenario;
  const b = s.preview?.scenario;
  if (!a || !b) return false;
  const eq = (x: string | null, y: string | null) => {
    if (x === null || y === null) return x === y;
    const dx = parseDecimal(x);
    const dy = parseDecimal(y);
    return dx !== null && dy !== null && dx.eq(dy);
  };
  return (
    eq(a.boundary, b.boundary) &&
    eq(a.hypotheticalSma, b.hypotheticalSma) &&
    a.positionVsSma === b.positionVsSma &&
    a.nextAboveSma === b.nextAboveSma &&
    a.newUpwardCross === b.newUpwardCross
  );
}

// ------------------------------------------------------------------ wiring
onWorkspaceEvent((e) => {
  if (e.type === 'source-changed') {
    if (get().open) closeLocal();
  } else if (e.type === 'chart-attached') syncOverlay();
  else if (e.type === 'booted' && e.view.dataMode === 'scenario' && e.view.scenarioEvaluationId) void restore(e.view.scenarioEvaluationId);
});

// Re-preview when the average's period changes or market data moves (the anchor window may have been corrected).
useWorkspace.subscribe((st, prev) => {
  if (!get().open) return;
  if (ruleLinePeriod(st) !== ruleLinePeriod(prev) || st.marketVersion !== prev.marketVersion) requestPreview();
});
