// Strip under the chart: the latest verified signal from the rule scan, one tap from its evidence.
import { barTime } from '../format.ts';
import { activeSource, evidenceEndpoint, ruleLinePeriod, runRule, selectEvidence, useWorkspace, verifiedMatchCount } from '../state/workspace.ts';
import { showRailTab } from './RightRail.tsx';

export function SignalsBar() {
  const result = useWorkspace((s) => s.result);
  const boot = useWorkspace((s) => s.boot);
  const period = useWorkspace((s) => ruleLinePeriod(s));
  useWorkspace((s) => s.marketVersion);
  const latest = result?.evidence.at(-1) ?? null;
  const bar = latest ? activeSource()?.get(evidenceEndpoint(latest)) : undefined;
  const verified = result?.phase === 'verified';
  const count = result ? verifiedMatchCount(result) : 0;

  return (
    <div className="mx-3 mb-3 flex min-h-11 shrink-0 items-center gap-3 rounded-xl border border-ink-700/70 bg-ink-950/50 px-3.5 py-2">
      <span className="label-eyebrow shrink-0 max-sm:hidden">Market signals</span>
      {latest ? (
        <button
          type="button"
          onClick={() => {
            showRailTab('evidence');
            selectEvidence(latest.id);
          }}
          className="flex min-w-0 items-center gap-2 text-left text-[13px] hover:text-lime"
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${verified ? 'bg-lime' : 'bg-warn'}`} aria-hidden="true" />
          <span className="truncate font-medium text-ink-100">{result?.query.kind === 'sma_cross' ? `SMA ${period} crossover detected` : 'Rule match detected'}</span>
          <span className="num shrink-0 text-ink-400">{barTime(bar)} UTC</span>
        </button>
      ) : (
        <span className="truncate text-[13px] text-ink-400">{result ? 'No crossings in this range' : 'Scan this chart for verified average crossings'}</span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-2">
        {result && <span className="num text-2xs text-ink-400 max-sm:hidden">{count.toLocaleString('en-US')} found{verified ? ' · verified' : ''}</span>}
        {result ? (
          <button type="button" onClick={() => showRailTab('evidence')} className="rounded-lg px-2.5 py-1 text-2xs font-medium text-ink-300 hover:bg-ink-800 hover:text-ink-100">
            View all
          </button>
        ) : (
          <button type="button" disabled={boot !== 'ready'} onClick={() => void runRule()} className="rounded-lg border border-lime/40 px-2.5 py-1 text-2xs font-medium text-lime hover:bg-lime/10 disabled:opacity-50">
            Scan
          </button>
        )}
      </span>
    </div>
  );
}
