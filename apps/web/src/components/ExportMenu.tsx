import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { activeSource, verifiedMatchCount, type RunResult } from '../state/workspace.ts';
import { buildEvidenceCsv, buildEvidenceJson, exportFileName, plural, type ExportInput } from './evidenceFormat.ts';

/** Copies an exact decimal string and announces the outcome. The value itself stays selectable as text. */
export function CopyExact({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const t = window.setTimeout(() => setState('idle'), 1600);
    return () => window.clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      onClick={() => {
        // navigator.clipboard is undefined outside secure contexts even though the DOM types say otherwise.
        if (!(navigator.clipboard as Clipboard | undefined)) return setState('failed');
        navigator.clipboard.writeText(value).then(
          () => setState('copied'),
          () => setState('failed'),
        );
      }}
      aria-label={`Copy exact ${label}`}
      className="shrink-0 rounded px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100"
    >
      <span aria-live="polite">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Select to copy' : 'Copy'}</span>
    </button>
  );
}

function saveFile(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke after the browser has started the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportInput(r: RunResult): ExportInput | null {
  if (r.phase !== 'verified' || !r.evaluation) return null;
  const source = activeSource();
  return {
    query: r.query,
    evaluation: r.evaluation,
    snapshot: r.snapshot,
    evidence: r.evidence,
    searchRange: r.searchRange,
    endpointTime: (barId) => {
      const t = source?.get(barId)?.time;
      return t ? (t.kind === 'instant' ? t.timestamp : t.date) : null;
    },
    exportedAt: new Date().toISOString(),
  };
}

/** "Export" disclosure in the results header: the verified result as CSV or JSON, exact decimal strings only. */
export function ExportMenu({ r }: { r: RunResult }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector('button')?.focus();
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !trigger.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);

  const input = exportInput(r);
  if (!input || !r.evaluation) return null;
  const evaluationId = r.evaluation.evaluationId;
  // Paging may stop early, and the server stores at most 1,000 matches: the summary's total says what is missing.
  const total = Math.max(verifiedMatchCount(r), r.evidence.length);
  const partial = r.evaluation.nextCursor !== null || total > r.evidence.length;

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const download = (kind: 'csv' | 'json') => {
    const fresh = exportInput(r);
    if (!fresh) return;
    if (kind === 'csv') saveFile(exportFileName(r.snapshot, evaluationId, 'csv'), buildEvidenceCsv(fresh), 'text/csv;charset=utf-8');
    else saveFile(exportFileName(r.snapshot, evaluationId, 'json'), buildEvidenceJson(fresh), 'application/json');
    close();
  };
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(menu.current?.querySelectorAll('button') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  };

  return (
    <div className="relative">
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((o) => !o)}
        className="rounded-md border border-ink-700 px-2.5 py-1 text-ink-300 hover:bg-ink-800 hover:text-ink-100"
      >
        Export
      </button>
      {open && (
        <div
          id={menuId}
          ref={menu}
          role="group"
          aria-label="Export the verified result"
          onKeyDown={onMenuKey}
          className="absolute right-0 top-full z-30 mt-1 w-60 rounded-md border border-ink-700 bg-ink-850 p-1 shadow-lg shadow-black/40"
        >
          <button type="button" onClick={() => download('csv')} className="block w-full rounded px-2.5 py-1.5 text-left text-ink-100 hover:bg-ink-800">
            Download CSV
          </button>
          <button type="button" onClick={() => download('json')} className="block w-full rounded px-2.5 py-1.5 text-left text-ink-100 hover:bg-ink-800">
            Download JSON
          </button>
          <p className="px-2.5 pb-1 pt-1.5 text-2xs text-ink-400">
            {plural(r.evidence.length, 'evidence item')} with exact decimals, the snapshot identity and hashes.
            {partial && (total > r.evidence.length ? ` Only ${r.evidence.length.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} matches are included.` : ' Not every match is included.')}
          </p>
        </div>
      )}
    </div>
  );
}
