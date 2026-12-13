// "Ask Trace" conversations: one thread per investigation, kept in sessionStorage, plus the in-flight request.
// The flow lives here rather than in the panel so switching rail tabs mid-question never loses the answer.
import { phoneContextLine } from '../phone/phoneStore.ts';
import { type Applied, applyActions, availableLine } from './actions.ts';
import { clearDrawings, drawingKey, showDrawings, useDrawings } from './drawings.ts';
import { describeEchoes } from './echoes.tsx';
import type { AgentTurnResponse, Snapshot } from '@trace/contracts';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { api } from '../api.ts';
import { activeSource, ensureAgentSnapshot, useWorkspace } from '../state/workspace.ts';
import { aiApi, isAbort, problemOf, type SnapshotDescription } from './aiApi.ts';
import { loadAiSettings } from './aiStore.ts';
import { buildHistory, describeDrawing } from './history.ts';
import { describeUserDrawings, markAsked, newestDrawingFacts, useUserDraw, viewLine } from '../draw/userDraw.ts';

export const MAX_MESSAGE = 2000;
// Answers carry their facts and trace (often 10-30 kB each); these caps keep sessionStorage well under its quota.
const MAX_ITEMS_PER_THREAD = 30;
const MAX_THREADS = 2;

export type ChatItem =
  | { kind: 'question'; id: string; at: string; text: string }
  | { kind: 'answer'; id: string; at: string; question: string; response: AgentTurnResponse; snapshot: Snapshot; applied?: Applied[] }
  | { kind: 'facts'; id: string; at: string; description: SnapshotDescription; snapshot: Snapshot }
  | {
      kind: 'problem';
      id: string;
      at: string;
      tone: 'error' | 'info';
      code: string;
      text: string;
      /** The question to send again, when asking again can help. */
      retry: string | null;
      /** Offer a way to Settings (missing or rejected key). */
      settings: boolean;
    };

export interface Pending {
  investigationId: string;
  kind: 'ask' | 'facts';
  phase: 'snapshot' | 'asking' | 'describing';
  startedAt: number;
  snapshotCapturedAt: string | null;
}

interface AskState {
  threads: Record<string, ChatItem[]>;
  pending: Pending | null;
}

export const useAsk = create<AskState>()(
  persist((): AskState => ({ threads: {}, pending: null }), {
    name: 'trace.ask.v1',
    version: 1,
    storage: createJSONStorage(() => ({
      getItem: (name) => sessionStorage.getItem(name),
      setItem: (name, value) => {
        try {
          sessionStorage.setItem(name, value);
        } catch {
          // Over quota or storage disabled: the conversation simply stays in memory for this page.
        }
      },
      removeItem: (name) => sessionStorage.removeItem(name),
    })),
    partialize: (s) => ({ threads: s.threads }),
  }),
);

const set = useAsk.setState;
const get = useAsk.getState;
let controller: AbortController | null = null;
let seq = 0;

const EMPTY: ChatItem[] = [];
export function useThread(investigationId: string | null | undefined): ChatItem[] {
  return useAsk((s) => (investigationId ? (s.threads[investigationId] ?? EMPTY) : EMPTY));
}

function itemId(): string {
  return `${Date.now().toString(36)}-${(++seq).toString(36)}`;
}

function append(investigationId: string, item: ChatItem): void {
  set((s) => {
    const thread = [...(s.threads[investigationId] ?? []), item].slice(-MAX_ITEMS_PER_THREAD);
    const others = Object.keys(s.threads).filter((k) => k !== investigationId).slice(-(MAX_THREADS - 1));
    const threads: Record<string, ChatItem[]> = {};
    for (const k of others) threads[k] = s.threads[k]!;
    threads[investigationId] = thread;
    return { threads };
  });
}

function patchAnswer(investigationId: string, id: string, applied: Applied[]): void {
  set((s) => {
    const thread = s.threads[investigationId];
    if (!thread) return {};
    return { threads: { ...s.threads, [investigationId]: thread.map((it) => (it.id === id && it.kind === 'answer' ? { ...it, applied } : it)) } };
  });
}

export function clearThread(investigationId: string): void {
  set((s) => {
    const threads = { ...s.threads };
    delete threads[investigationId];
    return { threads };
  });
}

class NoBars extends Error {}

function chartReady(): boolean {
  return useWorkspace.getState().boot === 'ready' && (activeSource()?.bars.length ?? 0) > 0;
}

function abortError(): Error {
  const e = new Error('Stopped');
  e.name = 'AbortError';
  return e;
}

function problemItem(err: unknown, retry: string | null, notDeployed: string): ChatItem {
  const base = { kind: 'problem' as const, id: itemId(), at: new Date().toISOString() };
  if (isAbort(err)) return { ...base, tone: 'info', code: 'ABORTED', text: 'Stopped before Trace answered.', retry, settings: false };
  if (err instanceof NoBars) {
    return { ...base, tone: 'info', code: 'NO_BARS', text: 'The chart has no bars loaded yet. Wait for data to arrive, then try again.', retry, settings: false };
  }
  const p = problemOf(err, notDeployed);
  switch (p.code) {
    case 'STALE_VIEW_REVISION':
      return { ...base, tone: 'error', code: p.code, text: 'The view changed while you asked. Ask again.', retry, settings: false };
    case 'AI_NOT_CONFIGURED':
      void loadAiSettings({ force: true });
      return { ...base, tone: 'error', code: p.code, text: p.message, retry: null, settings: true };
    case 'AI_KEY_REJECTED':
      return { ...base, tone: 'error', code: p.code, text: `${p.message} Check the key in Settings.`, retry: null, settings: true };
    case 'RATE_LIMITED':
      // The server's sentence names the limit (questions per hour, the shared key's budget, a busy engine, a
      // per-session cap). Asking again is offered only when waiting can help.
      return { ...base, tone: 'error', code: p.code, text: p.message, retry: p.retryable ? retry : null, settings: false };
    case 'NOT_DEPLOYED':
      return { ...base, tone: 'error', code: p.code, text: p.message, retry: null, settings: false };
    default:
      return { ...base, tone: 'error', code: p.code, text: p.message, retry, settings: false };
  }
}

/** Re-reads the investigation after a 409 so the next attempt binds to its current viewRevision. */
async function refreshInvestigation(): Promise<void> {
  const inv = useWorkspace.getState().investigation;
  if (!inv) return;
  try {
    const fresh = (await api.getInvestigation(inv.id)).investigation;
    if (fresh.viewRevision > (useWorkspace.getState().investigation?.viewRevision ?? -1)) useWorkspace.setState({ investigation: fresh });
  } catch {
    // The next attempt reports its own error.
  }
}

function begin(kind: Pending['kind']): { investigationId: string; ac: AbortController } | null {
  if (get().pending) return null;
  const inv = useWorkspace.getState().investigation;
  if (!inv) return null;
  const ac = new AbortController();
  controller = ac;
  set({ pending: { investigationId: inv.id, kind, phase: 'snapshot', startedAt: Date.now(), snapshotCapturedAt: null } });
  return { investigationId: inv.id, ac };
}

function patchPending(patch: Partial<Pending>): void {
  const p = get().pending;
  if (p) set({ pending: { ...p, ...patch } });
}

function finish(ac: AbortController): void {
  if (controller === ac) controller = null;
  set({ pending: null });
}

/**
 * What the analyst is told about the screen: the timeframe and visible window, the person's drawings (newest last,
 * flagged when just drawn), exact facts about the candles under the newest one, and the analyst's own marks.
 */
export function chartContext(): string[] {
  const view = viewLine();
  const mine = describeUserDrawings({ fresh: useUserDraw.getState().fresh }).slice(-18);
  const facts = mine.length ? newestDrawingFacts() : [];
  const { items, hidden } = useDrawings.getState();
  const ai = items
    .filter((d) => !hidden.includes(drawingKey(d)))
    .map((d) => `${d.by === 'agent' ? 'Their own agent drew' : 'You drew'}: ${describeDrawing(d)}`)
    .slice(-16);
  const avail = availableLine();
  return [...(view ? [view] : []), ...(avail ? [avail] : []), phoneContextLine(), ...mine, ...facts, ...describeEchoes(), ...ai].map((t) => t.slice(0, 300)).slice(0, 40);
}

export async function ask(text: string, opts: { afterConflict?: boolean; fast?: boolean } = {}): Promise<void> {
  const question = text.trim();
  if (!question || question.length > MAX_MESSAGE) return;
  const started = begin('ask');
  if (!started) return;
  const { investigationId, ac } = started;
  append(investigationId, { kind: 'question', id: itemId(), at: new Date().toISOString(), text: question });
  // Read the chart as the person sees it now (before the capture), and whether their newest drawing is new since
  // the last question: that is what "this" means.
  const onChart = chartContext();
  markAsked();
  try {
    if (opts.afterConflict) await refreshInvestigation();
    if (!chartReady()) throw new NoBars();
    const binding = await ensureAgentSnapshot();
    if (ac.signal.aborted) throw abortError();
    patchPending({ phase: 'asking', snapshotCapturedAt: binding.snapshot.capturedAt });
    const ws = useWorkspace.getState();
    // "This crossing" only makes sense when the selected evidence belongs to the snapshot the turn is bound to.
    const selectedEvidenceId = ws.result?.snapshot?.id === binding.snapshot.id ? ws.selectedEvidenceId : null;
    const response = await aiApi.turn(
      {
        investigationId: binding.investigationId,
        expectedViewRevision: binding.viewRevision,
        snapshotId: binding.snapshot.id,
        message: question,
        history: buildHistory(get().threads[investigationId] ?? []),
        onChart,
        selectedEvidenceId,
        fast: opts.fast === true,
      },
      ac.signal,
    );
    const answerId = itemId();
    append(investigationId, { kind: 'answer', id: answerId, at: new Date().toISOString(), question, response, snapshot: binding.snapshot });
    if (response.clearDrawings) clearDrawings();
    // Drawings belong to the series the answer was about: with a series switch they are drawn only if it fails.
    const switching = response.actions?.some((a) => a.kind === 'series') ?? false;
    if (!switching) showDrawings(response.drawings);
    const applied = await applyActions(response.actions, binding.snapshot.series.seriesKey);
    if (switching && useWorkspace.getState().seriesKey === binding.snapshot.series.seriesKey) showDrawings(response.drawings);
    if (applied.length) patchAnswer(investigationId, answerId, applied);
  } catch (err) {
    append(investigationId, problemItem(err, question, 'The AI analyst is not available on this server yet. Explain with engine facts may still work.'));
  } finally {
    finish(ac);
  }
}

/** No-AI path: the engine's deterministic description of the bound snapshot. Needs no key and no model call. */
export async function explainWithFacts(): Promise<void> {
  const started = begin('facts');
  if (!started) return;
  const { investigationId, ac } = started;
  try {
    if (!chartReady()) throw new NoBars();
    const binding = await ensureAgentSnapshot();
    if (ac.signal.aborted) throw abortError();
    patchPending({ phase: 'describing', snapshotCapturedAt: binding.snapshot.capturedAt });
    const description = await aiApi.describe(binding.snapshot.id, ac.signal);
    append(investigationId, { kind: 'facts', id: itemId(), at: new Date().toISOString(), description, snapshot: binding.snapshot });
  } catch (err) {
    append(investigationId, problemItem(err, null, 'Engine facts are not available on this server yet.'));
  } finally {
    finish(ac);
  }
}

export function stopAsking(): void {
  controller?.abort();
}
