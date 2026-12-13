import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { ChartController } from '../chart/ChartController.ts';
import { addIndicator, indicatorLabel, PERIOD_LIMITS, setMenuOpen, useIndicators, validK, type IndicatorDraft } from '../chart/indicatorStore.ts';
import { shortcutBlocked } from '../chart/keys.ts';

const field = 'num w-16 rounded-md border border-ink-700 bg-ink-800 px-2 py-1 text-right text-ink-100 hover:border-ink-600 aria-[invalid=true]:border-fall';
const addBtn = 'h-8 shrink-0 rounded-md border border-ink-600 px-3 text-ink-100 hover:bg-ink-800 disabled:opacity-50';

type Kind = 'sma' | 'ema' | 'bbands' | 'rsi';
const ROWS: Array<{ kind: Kind; title: string; hint: string; period: string }> = [
  { kind: 'sma', title: 'Moving average', hint: 'Simple average of closes', period: '50' },
  { kind: 'ema', title: 'Exponential average', hint: 'Weights recent closes more', period: '21' },
  { kind: 'bbands', title: 'Bollinger bands', hint: 'Average ± k standard deviations', period: '20' },
  { kind: 'rsi', title: 'RSI', hint: 'Own pane, 30 and 70 guides', period: '14' },
];

/** "Indicators" button (key I) with a small dialog that adds indicators to the chart. */
export function IndicatorMenu({ controller }: { controller: ChartController | null }) {
  const open = useIndicators((s) => s.menuOpen);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const panelId = useId();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'i' && e.key !== 'I') || shortcutBlocked(e)) return;
      e.preventDefault();
      setMenuOpen(!useIndicators.getState().menuOpen);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!open) return;
    setMessage(null);
    panel.current?.querySelector<HTMLInputElement>('input')?.focus();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !trigger.current?.contains(t)) setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  const close = () => {
    setMenuOpen(false);
    trigger.current?.focus();
  };

  const onPanelKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab' || !panel.current) return;
    // Keep Tab inside the dialog while it is open.
    const items = [...panel.current.querySelectorAll<HTMLElement>('input, button:not([disabled])')];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const add = (d: IndicatorDraft) => {
    const reason = addIndicator(d);
    setMessage(reason ? { tone: 'error', text: reason } : { tone: 'ok', text: `Added ${indicatorLabel(d)}.` });
  };

  const volumeAvailable = open ? (controller?.hasVolumeData() ?? false) : false;

  return (
    <div className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-ink-600 px-2.5 text-ink-100 hover:bg-ink-800"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-keyshortcuts="I"
        onClick={() => setMenuOpen(!open)}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M1.5 12.5 L5.5 7.5 L9 10 L14.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        Indicators
        <kbd className="rounded border border-ink-700 px-1 font-sans text-2xs text-ink-400">I</kbd>
      </button>
      {open && (
        <div
          ref={panel}
          id={panelId}
          role="dialog"
          aria-modal="false"
          aria-label="Add an indicator"
          onKeyDown={onPanelKey}
          // Below the sm breakpoint the chart is short and its ancestors scroll, so the panel becomes a bottom sheet
          // that no overflow can clip.
          className="absolute left-0 top-full z-40 mt-1.5 w-[360px] rounded-lg border border-ink-700 bg-ink-850 p-3 shadow-2xl shadow-black/40 max-sm:fixed max-sm:inset-x-2 max-sm:bottom-2 max-sm:top-auto max-sm:mt-0 max-sm:max-h-[80dvh] max-sm:w-auto max-sm:overflow-y-auto"
        >
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-medium text-ink-100">Add an indicator</h2>
            <button type="button" className="h-7 rounded-md px-2 text-ink-300 hover:bg-ink-800 hover:text-ink-100" onClick={close}>
              Close
            </button>
          </div>
          <p className="mb-3 text-2xs text-ink-400">Calculated exactly by the Trace engine in the background, from the bars on the chart.</p>
          <ul className="flex flex-col gap-2.5">
            {ROWS.map((r) => (
              <li key={r.kind}>
                <IndicatorRow row={r} onAdd={add} />
              </li>
            ))}
            <li className="flex items-center justify-between gap-3 border-t border-ink-700 pt-2.5">
              <div>
                <div className="text-ink-100">Volume</div>
                <div className="text-2xs text-ink-400">{volumeAvailable ? 'Bars along the bottom of the chart' : 'This feed does not report volume.'}</div>
              </div>
              <button type="button" className={addBtn} disabled={!volumeAvailable} onClick={() => add({ kind: 'volume' })}>
                Add
              </button>
            </li>
          </ul>
          <p aria-live="polite" className={`mt-2.5 min-h-4 text-2xs ${message?.tone === 'error' ? 'text-fall' : 'text-ink-300'}`}>
            {message?.text ?? ''}
          </p>
        </div>
      )}
    </div>
  );
}

function IndicatorRow({ row, onAdd }: { row: (typeof ROWS)[number]; onAdd: (d: IndicatorDraft) => void }) {
  const [period, setPeriod] = useState(row.period);
  const [k, setK] = useState('2');
  const id = useId();
  const [lo, hi] = PERIOD_LIMITS[row.kind];
  const n = Number(period);
  const periodOk = /^\d+$/.test(period) && n >= lo && n <= hi;
  const kOk = row.kind !== 'bbands' || validK(k);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!periodOk || !kOk) return;
    onAdd(row.kind === 'bbands' ? { kind: 'bbands', period: n, k } : { kind: row.kind, period: n });
  };

  return (
    <form className="flex items-center justify-between gap-3" onSubmit={submit} aria-labelledby={`${id}-t`}>
      <div className="min-w-0">
        <div id={`${id}-t`} className="text-ink-100">
          {row.title}
        </div>
        <div className="text-2xs text-ink-400">{row.hint}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <label className="flex items-center gap-1 text-2xs text-ink-400">
          <span className="sr-only">{row.title} length in bars, {lo} to {hi}</span>
          <span aria-hidden="true">N</span>
          <input className={field} inputMode="numeric" value={period} aria-invalid={!periodOk} onChange={(e) => setPeriod(e.target.value.trim())} />
        </label>
        {row.kind === 'bbands' && (
          <label className="flex items-center gap-1 text-2xs text-ink-400">
            <span className="sr-only">Band width in standard deviations, 0.1 to 10</span>
            <span aria-hidden="true">k</span>
            <input className={`${field} w-12`} inputMode="decimal" value={k} aria-invalid={!kOk} onChange={(e) => setK(e.target.value.trim())} />
          </label>
        )}
        <button type="submit" className={addBtn} disabled={!periodOk || !kOk}>
          Add
        </button>
      </div>
    </form>
  );
}
