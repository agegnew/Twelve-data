import { useEffect, useRef, useState } from 'react';
import { fmtTime } from '../format.ts';
import { dismissToast, openToast, setWatchEnabled, useLiveWatch, type WatchToast } from '../state/liveWatch.ts';
import { activeStore, useWorkspace } from '../state/workspace.ts';
import { newMatchTitle } from './evidenceFormat.ts';

const AUTO_DISMISS_MS = 12_000;

/** "Watch" switch for the rule strip. It is a plain button so it never submits the rule form. */
export function WatchToggle() {
  const enabled = useLiveWatch((s) => s.enabled);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={() => setWatchEnabled(!enabled)}
      title="Let me know when a newly closed bar matches this rule"
      className="flex items-center gap-2 rounded-md border border-ink-700 px-2.5 py-1 text-ink-300 hover:bg-ink-800"
    >
      <span aria-hidden="true" className={`relative inline-flex h-4 w-7 shrink-0 rounded-full transition-colors duration-150 ${enabled ? 'bg-rise/70' : 'bg-ink-600'}`}>
        <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-ink-100 transition-transform duration-150 ${enabled ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
      </span>
      Watch
    </button>
  );
}

function timeLabel(t: WatchToast['barTime']): string {
  return t.kind === 'instant' ? `${fmtTime(t.timestamp)} UTC` : t.date;
}

function focusEvidenceRow(evidenceId: string) {
  // The results list renders the row on the next frame; keyboard users land on the evidence they opened.
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-id="${CSS.escape(evidenceId)}"]`)?.focus());
}

function Toast({ t, synthetic }: { t: WatchToast; synthetic: boolean }) {
  const [shown, setShown] = useState(false);
  const [paused, setPaused] = useState(false);
  const remaining = useRef(AUTO_DISMISS_MS);

  useEffect(() => {
    const frame = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  // Pauses while hovered or focused so nobody loses a notification mid-read.
  useEffect(() => {
    if (paused) return;
    const started = Date.now();
    const timer = window.setTimeout(() => dismissToast(t.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(1000, remaining.current - (Date.now() - started));
    };
  }, [paused, t.id]);

  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaused(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          dismissToast(t.id);
        }
      }}
      className={`pointer-events-auto flex w-full max-w-sm items-start gap-1 rounded-lg border border-mark/40 bg-ink-850 py-1 pl-1 pr-1 shadow-lg shadow-black/40 transition duration-200 ease-out motion-reduce:transition-none ${shown ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
    >
      <button
        type="button"
        className="min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-left hover:bg-ink-800"
        onClick={() => {
          void openToast(t.id).then((id) => {
            if (id) focusEvidenceRow(id);
          });
        }}
      >
        <span className="block text-ink-100">
          {newMatchTitle(t.query)} <span className="num text-ink-300">· {timeLabel(t.barTime)}</span> · <span className="text-mark underline underline-offset-2">Open evidence</span>
        </span>
        <span className="mt-0.5 block text-2xs text-ink-400">
          Instant preview of the bar that just closed{synthetic ? ' on the synthetic feed' : ''}. Opening it verifies on the server.
        </span>
      </button>
      <button type="button" aria-label="Dismiss notification" className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-400 hover:bg-ink-800 hover:text-ink-100" onClick={() => dismissToast(t.id)}>
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2 2 L10 10 M10 2 L2 10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

/** Live-watch notifications: fixed bottom-right, at most three, announced politely. */
export function LiveWatch() {
  const toasts = useLiveWatch((s) => s.toasts);
  useWorkspace((s) => s.statusVersion);
  const synthetic = activeStore()?.identity?.provider === 'synthetic_fixture';
  return (
    <div role="status" aria-live="polite" aria-label="New matches" className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex flex-col items-end gap-2 sm:left-auto sm:right-4 sm:w-96">
      {toasts.map((t) => (
        <Toast key={t.id} t={t} synthetic={synthetic} />
      ))}
    </div>
  );
}
