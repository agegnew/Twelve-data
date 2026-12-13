import type { Bar, Evidence, Query } from '@trace/contracts';
import type { ReactNode } from 'react';
import { barTime, fmtClock } from '../format.ts';
import { useScenario } from '../state/scenario.ts';
import { activeSource, clearEvidenceSelection, focusOperand, useWorkspace, type OperandFocus, type RunResult } from '../state/workspace.ts';
import { displayAgainst, evidenceWindow, formulaFamily, operandLabel, predicateLine, priorHighBarId, signedThresholdPct } from './evidenceFormat.ts';
import { CopyExact } from './ExportMenu.tsx';
import { NextClosePanel } from './NextClosePanel.tsx';

function Value(props: { value: string | undefined; focus: OperandFocus; active: boolean; label: string; pct?: boolean; against?: string | undefined }) {
  const { value, focus, active, label, pct } = props;
  if (value === undefined) return <span className="text-ink-400">missing</span>;
  // Enough decimals that the two sides of the comparison never display as equal.
  const s = displayAgainst(value, props.against, pct ? 2 : 6, pct);
  return (
    <button
      type="button"
      onClick={() => focusOperand(focus)}
      aria-pressed={active}
      title={s.rounded ? `Exact value ${value}${pct ? '%' : ''}. Select to shade its source bars.` : 'Shade the source bars on the chart'}
      aria-label={`${label} ${value}${pct ? ' percent' : ''}`}
      className={`num rounded px-1.5 py-0.5 text-right underline decoration-dotted decoration-ink-600 underline-offset-4 ${active ? 'bg-mark/25 text-ink-100 decoration-mark' : 'text-ink-100 hover:bg-ink-800'}`}
    >
      {s.text}
    </button>
  );
}

function ProofRow(props: { label: string; bar: Bar | undefined; left: ReactNode; relation: string; right: ReactNode }) {
  return (
    <div role="row" className="contents">
      <div role="rowheader" className="py-2">
        <div className="text-ink-300">{props.label}</div>
        <div className="num text-2xs text-ink-400">{barTime(props.bar)} UTC</div>
      </div>
      <div role="cell" className="justify-self-end py-2">
        {props.left}
      </div>
      <div role="cell" className="py-2 text-center text-[16px] text-ink-100">
        {props.relation}
      </div>
      <div role="cell" className="justify-self-start py-2">
        {props.right}
      </div>
    </div>
  );
}

function ProofTable({ label, columns, children }: { label: string; columns: [string, string]; children: ReactNode }) {
  return (
    <div role="table" aria-label={label} className="mt-3 grid grid-cols-[auto_1fr_1.5rem_1fr] items-center gap-x-1 rounded-lg border border-ink-700 bg-ink-850 px-3 pb-1 pt-2">
      <div role="row" className="contents text-2xs text-ink-400">
        <span role="columnheader" />
        <span role="columnheader" className="justify-self-end pr-1.5">
          {columns[0]}
        </span>
        <span role="columnheader" />
        <span role="columnheader" className="pl-1.5">
          {columns[1]}
        </span>
      </div>
      {children}
    </div>
  );
}

interface ProofProps {
  e: Evidence;
  op: Record<string, string>;
  ids: string[];
  n: number;
  focus: OperandFocus;
  get: (id: string | undefined) => Bar | undefined;
}

function SmaProof({ e, op, ids, n, focus, get }: ProofProps) {
  const up = e.formulaId === 'sma_cross_up_v1';
  const v = (name: OperandFocus & string, label: string, against: string) => <Value value={op[name]} focus={name} active={focus === name} label={label} against={op[against]} />;
  return (
    <ProofTable label="Crossing conditions" columns={['Close', `${n}-bar average`]}>
      <ProofRow label="Bar before" bar={get(ids[n - 1])} left={v('previousClose', 'previous close', 'previousSma')} relation={up ? '≤' : '≥'} right={v('previousSma', `previous ${n}-bar average`, 'previousClose')} />
      <ProofRow label="This bar" bar={get(ids[n])} left={v('currentClose', 'close', 'currentSma')} relation={up ? '>' : '<'} right={v('currentSma', `${n}-bar average`, 'currentClose')} />
    </ProofTable>
  );
}

function ReturnProof({ e, op, ids, n, focus, get }: ProofProps) {
  const up = e.formulaId === 'return_up_v1';
  const signedThreshold = op.thresholdPct === undefined ? undefined : signedThresholdPct(e.formulaId, op.thresholdPct);
  return (
    <>
      <ProofTable label="Return inputs" columns={['Close', 'Return']}>
        <ProofRow label={operandLabel('baselineClose', n)} bar={get(ids[0])} left={<Value value={op.baselineClose} focus="baselineClose" active={focus === 'baselineClose'} label={operandLabel('baselineClose', n)} />} relation="" right={null} />
        <ProofRow
          label="This bar"
          bar={get(ids[n])}
          left={<Value value={op.currentClose} focus="currentClose" active={focus === 'currentClose'} label="close" />}
          relation="→"
          right={<Value value={op.returnPct} focus="returnPct" active={focus === 'returnPct'} label="return" pct against={signedThreshold} />}
        />
      </ProofTable>
      <p className="num mt-2 text-ink-300">
        Return <span className="text-ink-100">{op.returnPct === undefined ? 'missing' : displayAgainst(op.returnPct, signedThreshold, 2, true).text}</span> {up ? '>' : '<'} threshold{' '}
        <span className="text-ink-100">{signedThreshold === undefined ? 'missing' : `${signedThreshold.replace('-', '−')}%`}</span>
      </p>
    </>
  );
}

function PriorHighProof({ e, op, ids, n, focus, get }: ProofProps) {
  const src = activeSource();
  const highBarId = priorHighBarId(e, (id) => src?.get(id)?.high);
  return (
    <ProofTable label="Breakout condition" columns={['Close', `Prior ${n}-bar high`]}>
      <ProofRow
        label="This bar"
        bar={get(ids[n])}
        left={<Value value={op.currentClose} focus="currentClose" active={focus === 'currentClose'} label="close" against={op.priorHigh} />}
        relation=">"
        right={<Value value={op.priorHigh} focus="priorHigh" active={focus === 'priorHigh'} label={operandLabel('priorHigh', n)} against={op.currentClose} />}
      />
      <div role="row" className="contents">
        <div role="cell" className="col-span-4 pb-2 text-2xs text-ink-400">
          The prior high was set at <span className="num">{highBarId ? `${barTime(get(highBarId))} UTC` : 'a bar that is not loaded'}</span>. This bar's own high is not counted.
        </div>
      </div>
    </ProofTable>
  );
}

function heading(q: Query | null, e: Evidence, endBar: Bar | undefined, op: Record<string, string>, n: number): string {
  const at = `${barTime(endBar, true)} UTC`;
  switch (formulaFamily(e.formulaId)) {
    case 'sma_cross':
      return `Closed ${e.formulaId === 'sma_cross_up_v1' ? 'above' : 'below'} its ${n}-bar average at ${at}`;
    case 'return': {
      const bound = op.thresholdPct === undefined ? undefined : signedThresholdPct(e.formulaId, op.thresholdPct);
      const r = op.returnPct === undefined ? null : displayAgainst(op.returnPct, bound, 2, true).text;
      return `${e.formulaId === 'return_up_v1' ? 'Rose' : 'Fell'} ${r ?? ''} over ${n} ${n === 1 ? 'bar' : 'bars'} to ${at}`.replace(/\s+/g, ' ');
    }
    case 'prior_high_break':
      return `Closed above the prior ${n}-bar high at ${at}`;
    default:
      return q ? `Match at ${at}` : `Evidence at ${at}`;
  }
}

function explanation(e: Evidence, n: number, op: Record<string, string>): string {
  switch (e.formulaId) {
    case 'sma_cross_up_v1':
      return 'A crossing needs the bar before to sit at or below its average and this bar to close strictly above its own. Both conditions hold.';
    case 'sma_cross_down_v1':
      return 'A crossing needs the bar before to sit at or above its average and this bar to close strictly below its own. Both conditions hold.';
    case 'return_up_v1':
      return `A match needs the return over ${n} ${n === 1 ? 'bar' : 'bars'} to be strictly more than ${op.thresholdPct ?? 'the threshold'}%. It is decided exactly from the two closes, never from the rounded display.`;
    case 'return_down_v1':
      return `A match needs the return over ${n} ${n === 1 ? 'bar' : 'bars'} to be strictly below −${op.thresholdPct ?? 'threshold'}%. It is decided exactly from the two closes, never from the rounded display.`;
    case 'prior_high_break_v1':
      return `A breakout needs this close to be strictly above the highest high of the ${n} bars before it.`;
    default:
      return 'The server decided this with exact arithmetic.';
  }
}

function EvidenceSection({ r, e }: { r: RunResult; e: Evidence }) {
  const focus = useWorkspace((s) => s.focus);
  useWorkspace((s) => s.marketVersion);
  const source = activeSource();
  const get = (id: string | undefined) => (id ? source?.get(id) : undefined);
  const ids = e.inputBarIds;
  const n = evidenceWindow(e);
  const op = Object.fromEntries(e.operands.map((o) => [o.name, o.value])) as Record<string, string>;
  const endBar = get(ids[n]);
  const snap = r.snapshot;
  const unit = e.operands.find((o) => o.unit !== '%')?.unit ?? '';
  const synthetic = snap?.series.provider === 'synthetic_fixture';
  const predicate = predicateLine(e.formulaId);
  const family = formulaFamily(e.formulaId);
  const symbol = family === 'return' ? 'k' : 'N';
  const proofProps: ProofProps = { e, op, ids, n, focus, get };

  return (
    <section
      aria-label="Evidence"
      className="border-t border-ink-700 px-4 py-4"
      onKeyDown={(ev) => {
        if (ev.key === 'Escape') {
          ev.stopPropagation();
          clearEvidenceSelection();
        }
      }}
    >
      <h3 className="text-[15px] font-medium text-ink-100">{heading(r.query, e, endBar, op, n)}</h3>
      <p className="mt-1 text-ink-400">{explanation(e, n, op)}</p>
      {predicate && (
        <p className="mt-2 rounded-md bg-ink-850 px-2.5 py-1.5 font-code text-2xs text-ink-300">
          {predicate} <span className="text-ink-400">with {symbol} = {n}</span>
        </p>
      )}

      {family === 'sma_cross' && <SmaProof {...proofProps} />}
      {family === 'return' && <ReturnProof {...proofProps} />}
      {family === 'prior_high_break' && <PriorHighProof {...proofProps} />}
      <p className="mt-2 text-2xs text-ink-400">
        Prices in {unit}. The comparison uses exact decimals, never the rounded display. Select a number to shade the bars it comes from.
      </p>

      <h4 className="mt-4 text-ink-300">Exact values</h4>
      <dl className="mt-1 divide-y divide-ink-800 rounded-md border border-ink-800">
        {e.operands.map((o) => (
          <div key={o.name} className="flex items-start gap-2 px-2.5 py-1.5">
            <dt className="w-2/5 shrink-0 text-ink-400">{operandLabel(o.name, n)}</dt>
            <dd className="flex min-w-0 flex-1 items-start justify-between gap-2">
              <span className="num min-w-0 break-all font-code text-2xs leading-5 text-ink-100">
                {o.value} <span className="text-ink-400">{o.unit}</span>
              </span>
              <CopyExact value={o.value} label={operandLabel(o.name, n)} />
            </dd>
          </div>
        ))}
      </dl>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => focusOperand('inputs')}
          aria-pressed={focus === 'inputs'}
          className={`rounded-md border px-2.5 py-1 ${focus === 'inputs' ? 'border-mark bg-mark/15 text-ink-100' : 'border-ink-700 text-ink-300 hover:bg-ink-800'}`}
        >
          Shade all {ids.length} input bars
        </button>
        <span className="num text-ink-400">
          {barTime(get(ids[0]))}–{barTime(endBar)} UTC
        </span>
      </div>

      <details className="mt-3 text-ink-300">
        <summary className="cursor-pointer text-ink-300 hover:text-ink-100">Show the {ids.length} input bars</summary>
        <div className="mt-2 max-h-56 overflow-auto rounded-md border border-ink-800">
          <table className="num w-full text-2xs">
            <caption className="sr-only">Bars used by this result</caption>
            <thead className="sticky top-0 bg-ink-850 text-ink-400">
              <tr>
                <th className="px-2 py-1 text-left font-normal">Time UTC</th>
                <th className="px-2 py-1 text-right font-normal">Open</th>
                <th className="px-2 py-1 text-right font-normal">High</th>
                <th className="px-2 py-1 text-right font-normal">Low</th>
                <th className="px-2 py-1 text-right font-normal">Close</th>
              </tr>
            </thead>
            <tbody>
              {ids.map((id) => {
                const b = get(id);
                return (
                  <tr key={id} className="border-t border-ink-800">
                    <td className="px-2 py-1">{barTime(b)}</td>
                    <td className="px-2 py-1 text-right">{b?.open ?? 'missing'}</td>
                    <td className={`px-2 py-1 text-right ${family === 'prior_high_break' ? 'text-ink-100' : ''}`}>{b?.high ?? ''}</td>
                    <td className="px-2 py-1 text-right">{b?.low ?? ''}</td>
                    <td className="px-2 py-1 text-right text-ink-100">{b?.close ?? ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </details>

      <p className="mt-3 text-ink-400">
        {synthetic ? 'Source: synthetic feed generated by Trace, not market data.' : `Source: ${snap?.series.provider === 'twelve_data' ? 'Twelve Data' : snap?.series.provider} ${snap?.series.symbol}.`}{' '}
        Only bars the provider had finalised were used.
      </p>

      <details className="mt-3">
        <summary className="cursor-pointer text-ink-300 hover:text-ink-100">Technical details</summary>
        <dl className="mt-2">
          <Detail k="Evidence" v={e.id} />
          <Detail k="Formula" v={e.formulaId} />
          <Detail k="Snapshot" v={`${snap?.id ?? ''} (captured ${snap ? fmtClock(snap.capturedAt) : ''} UTC)`} />
          <Detail k="Data revision" v={snap?.dataRevision ?? ''} />
          <Detail k="Content hash" v={snap?.contentHash ?? ''} />
          <Detail k="Query hash" v={e.queryHash} />
          <Detail k="Engine" v={r.evaluation?.engineVersion ?? ''} />
          <Detail k="Policy" v={`${r.evaluation?.policy.barPolicy}, ${r.evaluation?.policy.gapPolicy}`} />
        </dl>
      </details>
    </section>
  );
}

function Detail({ k, v }: { k: string; v: string }) {
  return (
    <div className="grid grid-cols-[7.5rem_1fr] gap-x-2 py-0.5">
      <dt className="text-ink-400">{k}</dt>
      <dd className="break-all font-code text-2xs leading-5 text-ink-300">{v}</dd>
    </div>
  );
}

export function EvidenceInspector() {
  const r = useWorkspace((s) => s.result);
  const selectedId = useWorkspace((s) => s.selectedEvidenceId);
  const family = useWorkspace((s) => s.draft.family);
  const scenarioOpen = useScenario((s) => s.open);
  const e = r?.phase === 'verified' ? r.evidence.find((x) => x.id === selectedId) : undefined;
  return (
    <>
      {r && e && <EvidenceSection r={r} e={e} />}
      {(family === 'sma_cross' || scenarioOpen) && <NextClosePanel />}
    </>
  );
}
