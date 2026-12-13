import type { ScenarioResult } from '@trace/contracts';
import type { KeyboardEvent } from 'react';
import { barTime, fmtClock } from '../format.ts';
import { normalizePrice, stepFor } from '../state/priceInput.ts';
import {
  anchorBar,
  exitScenario,
  isCompleted,
  lastCompletedBarId,
  moveAnchor,
  openScenario,
  previewAgrees,
  resetAssumed,
  saveScenario,
  selectedCompletedBarId,
  setAssumedText,
  stepAssumed,
  useScenario,
  verifiedMatchesInputs,
} from '../state/scenario.ts';
import { activeSource, ruleLinePeriod, seriesIdentity, useWorkspace } from '../state/workspace.ts';
import { CopyExact } from './ExportMenu.tsx';
import { displayDecimal } from './evidenceFormat.ts';

type Scenario = Omit<ScenarioResult, 'baseSnapshotId'>;

const STATE_TEXT: Record<ScenarioResult['nextAboveSma'], string> = {
  match: 'Yes',
  no_match: 'No',
  insufficient_data: 'Not enough data',
  unavailable: 'Unavailable',
};
const POSITION_TEXT: Record<ScenarioResult['positionVsSma'], string> = {
  above: 'Above',
  at: 'Exactly at',
  below: 'Below',
  insufficient_data: 'Not enough data',
  unavailable: 'Unavailable',
};
const TONE: Record<string, string> = { match: 'text-rise', above: 'text-rise', no_match: 'text-ink-100', below: 'text-fall', at: 'text-avg' };

function reasonLine(code: string, period: number): string | null {
  switch (code) {
    case 'INSUFFICIENT_WARMUP':
      return `Needs ${period - 1} completed closes up to this bar.`;
    case 'PRIOR_SMA_UNAVAILABLE':
      return `This bar's own ${period}-bar average needs one more earlier close, so a new cross cannot be decided.`;
    case 'INPUT_NOT_RECONCILED':
      return 'A bar in the window is not final yet.';
    case 'WINDOW_NOT_COVERED':
    case 'UNKNOWN_INTERVAL_END':
      return 'The window spans a gap in the data.';
    case 'INVALID_PRICE':
      return 'A bar in the window has an invalid price.';
    case 'INVALID_ASSUMED_PRICE':
      return null; // the input's own message covers it
    case 'ANCHOR_NOT_IN_SNAPSHOT':
      return 'The anchor bar is not in the data.';
    default:
      return code;
  }
}

function Dec({ value }: { value: string | null | undefined }) {
  if (value === null || value === undefined) return <span className="text-ink-400">—</span>;
  const s = displayDecimal(value, 4);
  return (
    <span className="num" title={s.rounded ? `Exact value ${value}` : undefined}>
      {s.text}
    </span>
  );
}

function Cell({ sc, field }: { sc: Scenario | null | undefined; field: 'boundary' | 'hypotheticalSma' | 'position' | 'nextAboveSma' | 'newUpwardCross' }) {
  if (!sc) return <span className="text-ink-400">—</span>;
  if (field === 'boundary') return <Dec value={sc.boundary} />;
  if (field === 'hypotheticalSma') return <Dec value={sc.hypotheticalSma} />;
  const v = field === 'position' ? sc.positionVsSma : sc[field];
  return <span className={TONE[v] ?? 'text-ink-400'}>{field === 'position' ? POSITION_TEXT[sc.positionVsSma] : STATE_TEXT[sc[field]]}</span>;
}

function ClosedPanel({ period }: { period: number }) {
  useWorkspace((s) => s.marketVersion);
  const canOpen = lastCompletedBarId() !== null;
  return (
    <section aria-labelledby="nc-title" className="border-t border-ink-700 px-4 py-4">
      <h3 id="nc-title" className="text-[15px] font-medium text-ink-100">
        Test the next close
      </h3>
      <p className="mt-1 text-ink-400">
        Try a price for the next completed bar and see, exactly, whether it would close above its {period}-bar average. The price you try is hypothetical and never becomes market data.
      </p>
      <button
        type="button"
        onClick={() => openScenario()}
        disabled={!canOpen}
        className="mt-3 rounded-md border border-ink-600 px-3 py-1.5 text-ink-100 hover:bg-ink-800 disabled:opacity-50"
      >
        Test the next close
      </button>
      {!canOpen && <p className="mt-2 text-2xs text-ink-400">Waiting for a completed bar.</p>}
    </section>
  );
}

export function NextClosePanel() {
  const s = useScenario();
  const period = useWorkspace((st) => ruleLinePeriod(st));
  const inv = useWorkspace((st) => st.investigation);
  const pinned = useWorkspace((st) => st.pinned);
  useWorkspace((st) => st.marketVersion);
  useWorkspace((st) => st.selectedEvidenceId);
  if (!s.open) return <ClosedPanel period={period} />;

  const unit = seriesIdentity()?.currency ?? '';
  const anchor = anchorBar();
  const assumed = normalizePrice(s.assumedText);
  const step = anchor ? stepFor(anchor.close) : null;
  const preview = s.preview?.scenario ?? null;
  const verifiedCurrent = verifiedMatchesInputs(s, period);
  const verified = verifiedCurrent ? (s.verified?.scenario ?? null) : null;
  const saved = !!s.verified && inv?.view.dataMode === 'scenario' && inv.view.scenarioEvaluationId === s.verified.evaluationId;
  const selectedId = selectedCompletedBarId();
  const latestId = lastCompletedBarId();
  const reasons = (preview?.reasons ?? []).map((c) => reasonLine(c, period)).filter((x): x is string => !!x);
  const pinnedSnapshot = pinned?.snapshot ?? null;
  const anchorText = s.anchorKind === 'selected' ? 'the selected bar' : s.anchorKind === 'restored' ? 'the saved scenario' : 'the last completed bar';

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    stepAssumed(e.key === 'ArrowUp' ? 1 : -1, e.shiftKey ? 10 : 1);
  };

  return (
    <section
      aria-labelledby="nc-title"
      className="border-t border-ink-700 px-4 py-4"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !s.exiting) {
          e.stopPropagation();
          void exitScenario();
        }
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <h3 id="nc-title" className="text-[15px] font-medium text-ink-100">
          Test the next close
        </h3>
        <span className="rounded-md border border-warn/50 bg-warn/10 px-2 py-0.5 text-2xs text-warn">Hypothetical</span>
      </div>
      <p className="mt-1 text-ink-400">
        The next completed bar after <span className="num text-ink-300">{anchor ? `${barTime(anchor, true)} UTC` : 'a bar that is not loaded'}</span> ({anchorText}),
        against its {period}-bar average.
      </p>
      {anchor && !isCompleted(anchor) && <p className="mt-1 text-warn">This bar is not final yet, so the result cannot be decided.</p>}
      {(selectedId && selectedId !== s.anchorBarId) || (latestId && latestId !== s.anchorBarId) ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {selectedId && selectedId !== s.anchorBarId && (
            <button type="button" onClick={() => moveAnchor('selected')} className="rounded-md border border-ink-700 px-2.5 py-1 text-ink-300 hover:bg-ink-800">
              Use the selected bar
            </button>
          )}
          {latestId && latestId !== s.anchorBarId && (
            <button type="button" onClick={() => moveAnchor('last_completed')} className="rounded-md border border-ink-700 px-2.5 py-1 text-ink-300 hover:bg-ink-800">
              Use the latest completed bar
            </button>
          )}
        </div>
      ) : null}

      <label htmlFor="nc-assumed" className="mt-3 block text-ink-300">
        Assumed next close{unit ? ` (${unit})` : ''}
      </label>
      <div className="mt-1 flex items-center gap-1.5">
        <button
          type="button"
          onClick={(e) => stepAssumed(-1, e.shiftKey ? 10 : 1)}
          aria-label={step ? `Lower by ${step}` : 'Lower'}
          className="grid h-8 w-8 place-items-center rounded-md border border-ink-700 text-ink-100 hover:bg-ink-800"
        >
          −
        </button>
        <input
          id="nc-assumed"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={s.assumedText}
          onChange={(e) => setAssumedText(e.target.value)}
          onKeyDown={onKey}
          aria-invalid={!assumed}
          aria-describedby="nc-help"
          className={`num h-8 w-36 rounded-md border bg-ink-800 px-2 text-right text-ink-100 ${assumed ? 'border-ink-700 hover:border-ink-600' : 'border-fall'}`}
        />
        <button
          type="button"
          onClick={(e) => stepAssumed(1, e.shiftKey ? 10 : 1)}
          aria-label={step ? `Raise by ${step}` : 'Raise'}
          className="grid h-8 w-8 place-items-center rounded-md border border-ink-700 text-ink-100 hover:bg-ink-800"
        >
          +
        </button>
        <button type="button" onClick={resetAssumed} className="h-8 rounded-md px-2.5 text-ink-300 hover:bg-ink-800 hover:text-ink-100">
          Reset
        </button>
      </div>
      <p id="nc-help" className={`mt-1 text-2xs ${assumed ? 'text-ink-400' : 'text-fall'}`}>
        {assumed
          ? `Arrow keys step by ${step ?? 'one tick'}; hold Shift for ten steps. You can also drag the handle on the chart.`
          : 'Enter a price above 0, like 101.25.'}
      </p>

      <div aria-live="polite" className="mt-3">
        {preview?.boundary && (
          <p className="text-ink-300">
            It closes above its average exactly when it closes above <span className="text-ink-100"><Dec value={preview.boundary} /></span>.
          </p>
        )}
        <table className="mt-2 w-full text-left">
          <caption className="sr-only">Preview and verified results for the assumed next close</caption>
          <thead className="text-2xs text-ink-400">
            <tr>
              <th scope="col" className="py-1 font-normal">
                <span className="sr-only">Measure</span>
              </th>
              <th scope="col" className="py-1 text-right font-normal">
                Preview
              </th>
              <th scope="col" className="py-1 text-right font-normal">
                Verified
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-800">
            {(
              [
                ['boundary', 'Boundary close'],
                ['hypotheticalSma', `Next ${period}-bar average`],
                ['position', 'Next close vs average'],
                ['nextAboveSma', 'Next close above average'],
                ['newUpwardCross', 'New upward cross'],
              ] as const
            ).map(([field, label]) => (
              <tr key={field}>
                <th scope="row" className="py-1.5 pr-2 font-normal text-ink-400">
                  {label}
                </th>
                <td className="py-1.5 text-right">
                  <Cell sc={preview} field={field} />
                </td>
                <td className="py-1.5 pl-2 text-right">
                  <Cell sc={verified} field={field} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {preview?.newUpwardCross === 'no_match' && preview.nextAboveSma === 'match' && (
          <p className="mt-1 text-2xs text-ink-400">The bar before already closed above its average, so this would not be a new cross.</p>
        )}
        {reasons.length > 0 && (
          <ul className="mt-1 list-disc pl-4 text-2xs text-ink-400">
            {reasons.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        )}
        {preview?.boundary && (
          <div className="mt-2 flex items-start justify-between gap-2 rounded-md border border-ink-800 px-2.5 py-1.5">
            <span className="min-w-0 break-all font-code text-2xs leading-5 text-ink-300">
              Exact boundary {preview.boundary} {unit}
            </span>
            <CopyExact value={preview.boundary} label="boundary" />
          </div>
        )}
        <p className="mt-2 text-2xs text-ink-400">
          {verified
            ? `Verified on the server against snapshot ${s.verified ? s.verified.snapshotId : ''}${pinnedSnapshot && s.verified?.snapshotId === pinnedSnapshot.id ? ` (captured ${fmtClock(pinnedSnapshot.capturedAt)} UTC)` : ''}. ${previewAgrees(s) ? 'It matches the preview exactly.' : 'It differs from the preview, which used the bars on screen; the verified column is authoritative.'}`
            : s.verified
              ? `The saved result is for ${s.verified.scenario.assumedNextClose}. Save again to verify this price.`
              : 'Preview from the bars on screen. Save the scenario to verify it on the server.'}
          {saved && ' Saved to this investigation.'}
        </p>
      </div>

      {s.error && (
        <p role="alert" className="mt-2 text-fall">
          {s.error}
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void saveScenario()}
          disabled={!assumed || !anchor || s.saving || s.exiting || (saved && verifiedCurrent)}
          className="rounded-md bg-mark px-3.5 py-1.5 font-medium text-ink-950 hover:brightness-110 disabled:opacity-50"
        >
          {s.saving ? 'Saving…' : saved && verifiedCurrent ? 'Saved' : 'Save scenario'}
        </button>
        <button type="button" onClick={() => void exitScenario()} disabled={s.exiting} className="rounded-md border border-ink-600 px-3 py-1.5 text-ink-100 hover:bg-ink-800 disabled:opacity-50">
          {s.exiting ? 'Exiting…' : 'Exit scenario'}
        </button>
      </div>
      <p className="mt-3 text-2xs text-ink-400">
        Hypothetical. The assumed price is an input to this calculation only; it never enters the bars, markers or snapshots.
        {activeSource() && !pinned ? ' Saving freezes the loaded bars first.' : ''}
      </p>
    </section>
  );
}
