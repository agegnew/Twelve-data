import type { Evidence, Query } from '@trace/contracts';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { barTime } from '../format.ts';
import { queryLookback } from '../state/ruleModel.ts';
import { activeSource, clearEvidenceSelection, evidenceEndpoint, selectEvidence, stepEvidence, useWorkspace, verifiedMatchCount, type RunResult } from '../state/workspace.ts';
import { countMatches, displayAgainst, formulaFamily, plural, reasonText, resultHeading, signedThresholdPct } from './evidenceFormat.ts';
import { ExportMenu } from './ExportMenu.tsx';
import { OutcomesPanel } from './OutcomesPanel.tsx';

function Explanation({ r }: { r: RunResult }) {
  const s = r.evaluation?.summary ?? r.preview?.summary;
  if (!s) return null;
  const notChecked = s.endpoints - s.evaluated;
  const parityOk = r.phase !== 'verified' || !r.parityNote;
  const reasons = parityOk && r.preview ? Object.entries(r.preview.reasonCounts) : [];
  const lookback = queryLookback(r.query);
  return (
    <div className="space-y-1 text-ink-400">
      <p className="num">
        {s.evaluated.toLocaleString('en-US')} of {plural(s.endpoints, 'close')} checked
      </p>
      {reasons.length > 0 && notChecked > 0 && (
        <ul className="sr-only">
          {reasons.map(([code, n]) => (
            <li key={code}>{reasonText(code, n, lookback)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function emptyText(q: Query): string {
  switch (q.kind) {
    case 'sma_cross':
      return 'No crossings in this period. Try a shorter average, the other direction, or all loaded bars.';
    case 'return':
      return 'No moves this large in this period. Try a lower threshold, more bars, or all loaded bars.';
    case 'prior_high_break':
      return 'No breakouts in this period. Try a shorter lookback or all loaded bars.';
  }
}

/** The compact, display-rounded summary of one match for the list. Exact values live in the inspector. */
function RowSummary({ e }: { e: Evidence }) {
  const v = (name: string) => e.operands.find((o) => o.name === name)?.value;
  // Each side gets enough decimals to stay visibly distinct from what it is compared with.
  const d = (value: string | undefined, against?: string) => (value === undefined ? 'missing' : displayAgainst(value, against, 4).text);
  switch (formulaFamily(e.formulaId)) {
    case 'sma_cross':
      return (
        <>
          {d(v('currentClose'), v('currentSma'))} <span className="text-ink-400">vs avg</span> {d(v('currentSma'), v('currentClose'))}
        </>
      );
    case 'return': {
      const r = v('returnPct');
      const t = v('thresholdPct');
      const bound = t === undefined ? undefined : signedThresholdPct(e.formulaId, t);
      return (
        <>
          <span className={e.formulaId === 'return_up_v1' ? 'text-rise' : 'text-fall'}>{r === undefined ? 'missing' : displayAgainst(r, bound, 2, true).text}</span>{' '}
          <span className="text-ink-400">to</span> {d(v('currentClose'))}
        </>
      );
    }
    case 'prior_high_break':
      return (
        <>
          {d(v('currentClose'), v('priorHigh'))} <span className="text-ink-400">vs high</span> {d(v('priorHigh'), v('currentClose'))}
        </>
      );
    default:
      return <>{e.status}</>;
  }
}

export function ResultsPanel() {
  const r = useWorkspace((s) => s.result);
  const selected = useWorkspace((s) => s.selectedEvidenceId);
  useWorkspace((s) => s.marketVersion);
  const listRef = useRef<HTMLUListElement>(null);
  const source = activeSource();

  useEffect(() => {
    const list = listRef.current;
    if (!selected || !list) return;
    const row = list.querySelector<HTMLElement>(`[data-id="${CSS.escape(selected)}"]`);
    row?.scrollIntoView({ block: 'nearest' });
    // Keyboard stepping keeps focus on the selected row so the list stays navigable.
    if (row && list.contains(document.activeElement)) row.focus();
  }, [selected]);

  if (!r) {
    return (
      <div className="px-4 py-4 text-ink-400">
        <h2 className="mb-1 text-[15px] font-medium text-ink-100">Matches</h2>
        <p>Set a rule above and run it. Each match shows the exact prices behind it.</p>
      </div>
    );
  }

  const verified = r.phase === 'verified';
  const items = verified ? r.evidence : [];
  // The server's verified total; the list holds at most the 1,000 matches it stores.
  const total = verified ? verifiedMatchCount(r) : 0;

  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      stepEvidence(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const target = e.key === 'Home' ? items[0] : items[items.length - 1];
      if (target) selectEvidence(target.id);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      clearEvidenceSelection();
    }
  };

  return (
    <div className="flex flex-col">
      <div className="space-y-2 px-4 pb-2 pt-4">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-[15px] font-medium text-ink-100">{resultHeading(r.query)}</h2>
          <div className="flex shrink-0 items-center gap-2">
            {verified && <span className="num text-ink-300">{total.toLocaleString('en-US')}</span>}
            {verified && <ExportMenu r={r} />}
          </div>
        </div>
        {!verified && r.phase !== 'failed' && (
          <p className="text-ink-400">
            {r.preview ? `Preview finds ${countMatches(r.query, r.preview.matchBarIds.length)}. Freezing the data and verifying on the server…` : 'Computing a preview…'}
          </p>
        )}
        {r.phase === 'failed' && (
          <p className="text-fall">
            {r.error} {r.preview && `The preview's ${countMatches(r.query, r.preview.matchBarIds.length)} on the chart are unverified.`}
          </p>
        )}
        <Explanation r={r} />
        {r.capturedNewer && <p className="text-warn">New prices arrived while freezing, so the verified check used slightly newer data than the preview.</p>}
        {r.parityNote && <p className="text-warn">{r.parityNote}</p>}
        {r.searchLimit && (
          <p className="text-warn">
            A snapshot holds at most 5,000 bars, so the newest {plural(r.searchLimit.searched, 'bar')} of {r.searchLimit.requested.toLocaleString('en-US')} were searched.
          </p>
        )}
        {verified && (r.evaluation?.nextCursor || total > items.length) && (
          <p className="text-warn">
            Listing {items.length.toLocaleString('en-US')} of {plural(total, 'match', 'matches')}. Narrow the period to see the rest.
          </p>
        )}
        {verified && items.length === 0 && <p className="text-ink-300">{emptyText(r.query)}</p>}
        {verified && items.length > 0 && (
          <div className="flex gap-2">
            <button type="button" className="rounded-md border border-ink-700 px-2.5 py-1 text-ink-300 hover:bg-ink-800" onClick={() => stepEvidence(-1)}>
              Earlier
            </button>
            <button type="button" className="rounded-md border border-ink-700 px-2.5 py-1 text-ink-300 hover:bg-ink-800" onClick={() => stepEvidence(1)}>
              Later
            </button>
          </div>
        )}
      </div>
      {items.length > 0 && (
        <ul ref={listRef} onKeyDown={onListKey} className="max-h-64 min-h-24 shrink-0 overflow-y-auto border-y border-ink-800 px-2 py-1" aria-label={`${resultHeading(r.query)}. Arrow keys move between matches; Escape clears the selection.`}>
          {items.map((e) => {
            const isSel = e.id === selected;
            return (
              <li key={e.id}>
                <button
                  type="button"
                  data-id={e.id}
                  aria-current={isSel ? 'true' : undefined}
                  onClick={() => selectEvidence(e.id)}
                  className={`num grid w-full grid-cols-[auto_1fr] gap-x-3 rounded-md px-2 py-1.5 text-left ${isSel ? 'bg-mark/15 text-ink-100' : 'text-ink-300 hover:bg-ink-800'}`}
                >
                  <span className="text-ink-100">{barTime(source?.get(evidenceEndpoint(e)), true)}</span>
                  <span className="justify-self-end">
                    <RowSummary e={e} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {verified && items.length > 0 && r.evaluation && <OutcomesPanel evaluationId={r.evaluation.evaluationId} />}
    </div>
  );
}
