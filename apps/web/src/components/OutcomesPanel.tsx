import type { OutcomeHorizonSummary, OutcomesResponse } from '@trace/contracts';
import { useEffect, useState } from 'react';
import { api, ApiFailure } from '../api.ts';
import { displayPct } from './evidenceFormat.ts';

const HORIZONS = [5, 10, 20] as const;

type Load =
  | { status: 'loading'; evaluationId: string }
  | { status: 'ready'; evaluationId: string; data: OutcomesResponse }
  | { status: 'hidden'; evaluationId: string }
  | { status: 'error'; evaluationId: string };

function Pct({ value, exact }: { value: string | null; exact: boolean }) {
  if (value === null) {
    return (
      <span className="text-ink-400">
        —<span className="sr-only">not available</span>
      </span>
    );
  }
  const s = displayPct(value);
  const tone = s.text.startsWith('+') ? 'text-rise' : s.text.startsWith('−') ? 'text-fall' : 'text-ink-100';
  if (exact) return <span className={`break-all font-code ${tone}`}>{value}%</span>;
  return (
    <span className={tone} title={`Exact value ${value}%`}>
      {s.text}
    </span>
  );
}

function Count({ n, of, label }: { n: number; of: number; label: string }) {
  return (
    <span title={`${n} of ${of} observed ${label}`} className={n === 0 ? 'text-ink-400' : 'text-ink-100'}>
      {n}
    </span>
  );
}

/**
 * "What happened next": for a verified result with matches, the observed close-to-close return a few bars after each
 * match, read from the same frozen snapshot. Hidden when the server does not offer it (404/422) or there are no matches.
 */
export function OutcomesPanel({ evaluationId }: { evaluationId: string }) {
  const [load, setLoad] = useState<Load>({ status: 'loading', evaluationId });
  const [exact, setExact] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoad({ status: 'loading', evaluationId });
    api.outcomes(evaluationId, HORIZONS, ctrl.signal).then(
      (data) => {
        // Only the evaluation this panel is showing may land.
        if (!ctrl.signal.aborted && data.evaluationId === evaluationId) setLoad({ status: 'ready', evaluationId, data });
      },
      (err: unknown) => {
        if (ctrl.signal.aborted) return;
        const quiet = err instanceof ApiFailure && (err.status === 404 || err.status === 422);
        setLoad(quiet ? { status: 'hidden', evaluationId } : { status: 'error', evaluationId });
      },
    );
    return () => ctrl.abort();
  }, [evaluationId, attempt]);

  if (load.evaluationId !== evaluationId || load.status === 'hidden') return null;
  if (load.status === 'loading') {
    return <p className="px-4 py-3 text-2xs text-ink-400">Reading what happened next…</p>;
  }
  if (load.status === 'error') {
    return (
      <p className="px-4 py-3 text-2xs text-ink-400">
        Could not load what happened next.{' '}
        <button type="button" className="underline hover:text-ink-100" onClick={() => setAttempt((a) => a + 1)}>
          Try again
        </button>
      </p>
    );
  }

  const rows: OutcomeHorizonSummary[] = load.data.horizons;
  if (!rows.length || rows.every((h) => h.matches === 0)) return null;
  const showUnavailable = rows.some((h) => h.unavailable > 0);

  return (
    <section aria-labelledby="outcomes-title" className="px-4 pb-4 pt-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 id="outcomes-title" className="text-ink-100">
          What happened next
        </h3>
        <button type="button" aria-pressed={exact} onClick={() => setExact((v) => !v)} className="rounded px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100">
          {exact ? 'Rounded values' : 'Exact values'}
        </button>
      </div>
      <div className="mt-2 overflow-x-auto rounded-md border border-ink-800">
        <table className="num w-full text-2xs">
          <caption className="sr-only">Observed close-to-close returns after each match, by number of bars later</caption>
          <thead className="bg-ink-850 text-ink-400">
            <tr>
              <th scope="col" className="px-2 py-1 text-left font-normal">
                After
              </th>
              <th scope="col" className="px-1.5 py-1 text-right font-normal">
                Higher
              </th>
              <th scope="col" className="px-1.5 py-1 text-right font-normal">
                Lower
              </th>
              <th scope="col" className="px-1.5 py-1 text-right font-normal">
                Same
              </th>
              <th scope="col" className="px-1.5 py-1 text-right font-normal" title="The snapshot ends before this many bars had passed, or a bar in between was not final">
                Too recent
              </th>
              {showUnavailable && (
                <th scope="col" className="px-1.5 py-1 text-right font-normal">
                  Unavailable
                </th>
              )}
              <th scope="col" className="px-1.5 py-1 text-right font-normal">
                Median
              </th>
              <th scope="col" className="px-2 py-1 text-right font-normal">
                Mean
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((h) => (
              <tr key={h.bars} className="border-t border-ink-800">
                <th scope="row" className="whitespace-nowrap px-2 py-1.5 text-left font-normal text-ink-300">
                  {h.bars} bars
                </th>
                <td className="px-1.5 py-1.5 text-right">
                  <Count n={h.higher} of={h.observed} label="higher" />
                </td>
                <td className="px-1.5 py-1.5 text-right">
                  <Count n={h.lower} of={h.observed} label="lower" />
                </td>
                <td className="px-1.5 py-1.5 text-right">
                  <Count n={h.unchanged} of={h.observed} label="unchanged" />
                </td>
                <td className="px-1.5 py-1.5 text-right text-ink-400">{h.insufficient}</td>
                {showUnavailable && <td className="px-1.5 py-1.5 text-right text-ink-400">{h.unavailable}</td>}
                <td className="px-1.5 py-1.5 text-right">
                  <Pct value={h.medianReturnPct} exact={exact} />
                </td>
                <td className="px-2 py-1.5 text-right">
                  <Pct value={h.meanReturnPct} exact={exact} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-2xs text-ink-400">
        Observed in the frozen snapshot after each match. Not a forecast. Returns are close to close, counted from the matching bar.
      </p>
    </section>
  );
}
