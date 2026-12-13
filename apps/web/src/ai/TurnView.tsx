// One item of an Ask Trace conversation: the question, an answer with its tool trace, an engine-facts summary, or a
// problem. Answers keep the snapshot they were bound to, so "Show on chart" always replays the analysed result.
import { showDrawings } from './drawings.ts';
import type { AgentFact, AgentToolName, AgentToolTrace, AgentTurnResponse, Query, Snapshot } from '@trace/contracts';
import { useCallback, useMemo, useState } from 'react';
import { count, fmtClock } from '../format.ts';
import {
  focusBars,
  selectEvidence,
  selectEvidenceById,
  setDraft,
  showEvaluation,
  useWorkspace,
  verifiedMatchCount,
  type FocusBarsOutcome,
  type RuleDraft,
  type RunResult,
} from '../state/workspace.ts';
import { problemOf } from './aiApi.ts';
import type { ChatItem } from './askStore.ts';
import { EvidenceChip, RichText } from './FactText.tsx';
import { ChevronIcon, SparkIcon } from './icons.tsx';
import { openSettings } from './navigation.ts';
import { createMatcher } from './numbers.ts';
import { fmtLatency, PROVIDER_INFO } from './providers.ts';
import { PhoneInline } from '../phone/PhoneInline.tsx';

type AnswerItemData = Extract<ChatItem, { kind: 'answer' }>;
type FactsItemData = Extract<ChatItem, { kind: 'facts' }>;
type ProblemItemData = Extract<ChatItem, { kind: 'problem' }>;

const TOOL_WORDS: Record<AgentToolName, string> = {
  readSnapshot: 'Read the snapshot',
  readEvidence: 'Read one piece of evidence',
  evaluateRule: 'Ran a rule on the snapshot',
  evaluateNextClose: 'Worked out a next-close scenario',
  proposeView: 'Proposed a chart view',
};

export function describeQuery(q: Query): string {
  switch (q.kind) {
    case 'sma_cross':
      return `closes crossing ${q.direction === 'up' ? 'above' : 'below'} the ${q.period}-bar average`;
    case 'return':
      return `${q.intervals}-bar returns ${q.direction === 'up' ? 'above' : 'below'} ${q.direction === 'up' ? '' : '−'}${q.thresholdPct}%`;
    case 'prior_high_break':
      return `closes breaking the prior ${q.lookback}-bar high`;
  }
}

/** What to tell the person when a fact chip's bars could not be shown; null when they are on the chart. */
export function factNote(outcome: FocusBarsOutcome, series: string): string | null {
  if (outcome === 'other_series') return `This answer is about ${series}. Switch the chart to it to see these bars.`;
  if (outcome === 'not_on_chart') return 'These bars are not loaded on the chart now.';
  return null;
}

function snapshotLabel(s: Snapshot): string {
  return `captured ${fmtClock(s.capturedAt)} UTC`;
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

/** Stored evaluateRule results the chart can replay, one per evaluation. */
function chartableRules(trace: readonly AgentToolTrace[]): Array<{ evaluationId: string; query: Query }> {
  const seen = new Set<string>();
  const out: Array<{ evaluationId: string; query: Query }> = [];
  for (const t of trace) {
    if (t.tool !== 'evaluateRule' || t.status !== 'succeeded' || !t.evaluationId || !t.query || seen.has(t.evaluationId)) continue;
    seen.add(t.evaluationId);
    out.push({ evaluationId: t.evaluationId, query: t.query });
  }
  return out;
}

type Note = { tone: 'ok' | 'info' | 'error'; text: string; undo?: { runId: string; before: { result: RunResult | null; selectedEvidenceId: string | null; draft: RuleDraft } } };

function NoteLine({ note, onUndo }: { note: Note; onUndo: (n: NonNullable<Note['undo']>) => void }) {
  return (
    <p className={`flex flex-wrap items-center gap-x-2 text-2xs leading-5 ${note.tone === 'error' ? 'text-fall' : note.tone === 'ok' ? 'text-ink-300' : 'text-ink-400'}`}>
      <span>{note.text}</span>
      {note.undo && (
        <button type="button" onClick={() => onUndo(note.undo!)} className="rounded px-1 text-mark underline-offset-2 hover:underline">
          Undo
        </button>
      )}
    </p>
  );
}

function NumberBadge({ check }: { check: AgentTurnResponse['numberCheck'] | undefined }) {
  if (!check || check.total === 0) return null;
  const flagged = check.unverified.length > 0 || check.verified < check.total;
  // The server's rules: a signed number must equal a signed value, an unsigned one matches by size (the direction is
  // in words), and indicator settings count only for indicators this turn computed. Fact labels are not a source.
  const rules = 'A number with a sign must match the signed value; one without a sign matches by size. Indicator settings such as "SMA 20" count only for indicators this answer computed.';
  const title = flagged
    ? `${check.total - check.verified} of ${check.total} numbers match no value in this turn's engine results or your question. They are underlined in the answer; a value the engine did not compute shows as "(value unavailable)". ${rules}`
    : `Every number in this answer matches a value in this turn's engine results or your question. ${rules}`;
  return (
    <span title={title} className={`num rounded border px-1.5 ${flagged ? 'border-warn/50 bg-warn/10 text-warn' : 'border-rise/40 text-rise'}`}>
      Numbers matched {check.verified}/{check.total}
    </span>
  );
}

function compactJson(input: Record<string, unknown>): string {
  const s = JSON.stringify(input);
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
}

function TraceDetails({ r, onEvidence }: { r: AgentTurnResponse; onEvidence: (id: string) => void }) {
  const provider = (r.provider && PROVIDER_INFO[r.provider]?.label) || 'Provider not reported';
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded text-ink-300 hover:text-ink-100 [&::-webkit-details-marker]:hidden">
        <ChevronIcon size={14} className="-rotate-90 transition-transform group-open:rotate-0" />
        How Trace answered
        <span className="text-ink-400">· {count(r.toolTrace.length, 'engine call')}</span>
      </summary>
      <div className="mt-2 space-y-2">
        {r.toolTrace.length === 0 ? (
          <p className="text-2xs text-ink-400">The model answered without calling an engine tool.</p>
        ) : (
          <ol className="space-y-2">
            {r.toolTrace.map((t, i) => {
              const latency = r.toolLatencyMs?.[i];
              return (
                <li key={i} className="rounded-md border border-ink-700 bg-ink-900 px-3 py-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className={t.status === 'failed' ? 'text-fall' : 'text-ink-100'}>
                      {i + 1}. {TOOL_WORDS[t.tool] ?? t.tool}
                      {t.status === 'failed' && ' (failed)'}
                    </span>
                    {latency !== undefined && <span className="num shrink-0 text-2xs text-ink-400">{fmtLatency(latency)}</span>}
                  </div>
                  {t.summary && <p className="mt-0.5 text-ink-300">{t.summary}</p>}
                  {t.input && Object.keys(t.input).length > 0 && (
                    <pre className="mt-1 whitespace-pre-wrap break-all font-code text-2xs leading-5 text-ink-400">
                      <span className="sr-only">Input: </span>
                      {compactJson(t.input)}
                    </pre>
                  )}
                  {t.evidenceIds.length > 0 && (
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {t.evidenceIds.slice(0, 6).map((id) => (
                        <EvidenceChip key={id} id={id} onSelect={onEvidence} />
                      ))}
                      {t.evidenceIds.length > 6 && <span className="text-2xs text-ink-400">+{t.evidenceIds.length - 6} more</span>}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
        <p className="text-2xs text-ink-400">
          {provider} · <span className="font-code">{r.model || 'model not reported'}</span>
          {r.latencyMs > 0 && (
            <>
              {' '}
              · <span className="num">{fmtLatency(r.latencyMs)}</span> total
            </>
          )}
        </p>
      </div>
    </details>
  );
}

export function QuestionItem({ text }: { text: string }) {
  return (
    <div className="ml-auto w-fit max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md border border-mark/25 bg-mark/14 px-3.5 py-2 text-ink-100">
      <span className="sr-only">You asked: </span>
      {text}
    </div>
  );
}

export function AnswerItem({ item }: { item: AnswerItemData }) {
  const r = item.response;
  const unverified = r.numberCheck?.unverified;
  const matcher = useMemo(() => createMatcher(r.facts ?? [], unverified ?? [], 'exact'), [r.facts, unverified]);
  const [note, setNote] = useState<Note | null>(null);
  const [busy, setBusy] = useState(false);
  const rules = chartableRules(r.toolTrace ?? []);
  const unavailable = r.status === 'unavailable';
  const series = `${item.snapshot.series.symbol} ${item.snapshot.series.interval}`;

  const onEvidence = useCallback((id: string) => {
    if (selectEvidenceById(id)) {
      setNote({ tone: 'ok', text: `Selected ${shortId(id)} on the chart. Its details are under Evidence.` });
      return;
    }
    setNote({ tone: 'info', text: `${shortId(id)} is not part of the result on the chart. Use Show on chart for the rule that found it, then select it again.` });
  }, []);
  const answerSeries = item.snapshot.series.seriesKey;
  const onFact = useCallback(
    (fact: AgentFact) => {
      const text = factNote(focusBars(fact.barIds, answerSeries), series);
      if (text) setNote({ tone: 'info', text });
    },
    [answerSeries, series],
  );

  const show = async (evaluationId: string, query: Query) => {
    const st = useWorkspace.getState();
    const before = { result: st.result, selectedEvidenceId: st.selectedEvidenceId, draft: st.draft };
    setBusy(true);
    try {
      const ok = await showEvaluation(evaluationId, query, item.snapshot);
      if (!ok) {
        const otherSeries = useWorkspace.getState().seriesKey !== item.snapshot.series.seriesKey;
        setNote({
          tone: 'info',
          text: otherSeries ? `This answer is about ${series}. Switch the chart to it to see the markers.` : 'A newer result reached the chart first, so this one was not drawn. Try again.',
        });
        return;
      }
      const now = useWorkspace.getState().result;
      setNote({
        tone: 'ok',
        text: `On the chart: ${count(now ? verifiedMatchCount(now) : 0, 'match', 'matches')} for ${describeQuery(query)}, from the snapshot ${snapshotLabel(item.snapshot)}.`,
        undo: now ? { runId: now.runId, before } : undefined,
      });
    } catch (err) {
      setNote({ tone: 'error', text: problemOf(err, 'That stored result could not be loaded.').message });
    } finally {
      setBusy(false);
    }
  };

  const undo = (u: NonNullable<Note['undo']>) => {
    if (useWorkspace.getState().result?.runId !== u.runId) {
      setNote({ tone: 'info', text: 'The chart has changed since, so there is nothing to undo.' });
      return;
    }
    setDraft(u.before.draft);
    useWorkspace.setState({ result: u.before.result, focus: null });
    // Re-selecting redraws (or clears) the evidence overlay too, so no price lines of the undone result stay behind.
    selectEvidence(u.before.selectedEvidenceId, { scroll: false });
    setNote({ tone: 'info', text: 'Restored what the chart showed before.' });
  };

  return (
    <article aria-label="Answer from Trace" className={`space-y-3 rounded-2xl rounded-bl-md border px-4 py-3 ${unavailable ? 'border-fall/30 bg-fall/5' : 'border-ink-700/60 bg-ink-950/40'}`}>
      <div className="flex flex-wrap items-center gap-2 text-2xs">
        <NumberBadge check={r.numberCheck} />
        {r.status === 'unsupported' && <span className="rounded border border-ink-600 px-1.5 text-ink-300">Outside what the engine can check</span>}
        {unavailable && <span className="rounded border border-fall/40 px-1.5 text-fall">Answer incomplete</span>}
        {r.drawings && r.drawings.length > 0 && (
          <button type="button" onClick={() => showDrawings(r.drawings)} className="ml-auto rounded-full border border-mark/40 px-2 py-0.5 text-mark hover:bg-mark/10">
            Show on chart · {r.drawings.length}
          </button>
        )}
      </div>

      {r.answer.trim() ? (
        <RichText text={r.answer} matcher={matcher} onEvidence={onEvidence} onFact={onFact} className={unavailable ? 'text-ink-300' : ''} />
      ) : (
        <p className="text-ink-400">{unavailable ? 'The AI provider did not finish this answer.' : 'The answer was empty.'}</p>
      )}
      {item.applied && item.applied.length > 0 && (
        <ul aria-label="Changes Trace made to the chart" className="space-y-1">
          {item.applied.map((a, i) =>
            a.needsPhone ? (
              <li key={i} className="text-xs text-ink-200">
                <span className="flex items-start gap-1.5">
                  <span aria-hidden="true" className="text-mark">☎</span>
                  <span>{a.text}</span>
                </span>
                <PhoneInline />
              </li>
            ) : (
              <li key={i} className={`flex items-start gap-1.5 text-xs ${a.ok ? 'text-ink-200' : 'text-warn'}`}>
                <span aria-hidden="true" className={a.ok ? 'text-mark' : ''}>
                  {a.ok ? '✓' : '!'}
                </span>
                <span>{a.text}</span>
              </li>
            ),
          )}
        </ul>
      )}
      {unavailable && <p className="text-2xs text-fall">The AI provider stopped before finishing. The steps it completed are listed below; the chart controls work as usual.</p>}

      {(rules.length > 0 || r.needsOriginalView) && (
        <div className="space-y-2">
          {r.needsOriginalView && (
            <p className="text-2xs leading-5 text-ink-400">
              This answer analysed the snapshot {snapshotLabel(item.snapshot)}, not what the chart shows now.
              {rules.length > 0 ? ' Open analyzed view puts that result back on the chart.' : ' Its numbers refer to that snapshot.'}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {rules.map((rule, i) => (
              <button
                key={rule.evaluationId}
                type="button"
                disabled={busy}
                onClick={() => void show(rule.evaluationId, rule.query)}
                className="min-h-8 rounded-md border border-mark/50 px-2.5 text-ink-100 hover:bg-mark/10 disabled:opacity-60"
                title={`Draw ${describeQuery(rule.query)} from this answer on the chart`}
              >
                {r.needsOriginalView && i === 0 ? 'Open analyzed view' : rules.length > 1 ? `Show on chart: ${describeQuery(rule.query)}` : 'Show on chart'}
              </button>
            ))}
          </div>
        </div>
      )}

      <div aria-live="polite">{note && <NoteLine note={note} onUndo={undo} />}</div>

      <div className="space-y-2 border-t border-ink-700/70 pt-2 text-2xs">
        <p className="text-ink-400">
          Answer uses snapshot · <span className="num">{snapshotLabel(item.snapshot)}</span> · {series}
        </p>
        <TraceDetails r={r} onEvidence={onEvidence} />
      </div>
    </article>
  );
}

export function FactsItem({ item }: { item: FactsItemData }) {
  const matcher = useMemo(() => createMatcher(item.description.facts, [], 'display'), [item.description.facts]);
  const [note, setNote] = useState<string | null>(null);
  const onEvidence = useCallback((id: string) => {
    setNote(selectEvidenceById(id) ? null : `${shortId(id)} is not part of the result on the chart.`);
  }, []);
  const factSeries = item.snapshot.series;
  const onFact = useCallback(
    (fact: AgentFact) => setNote(factNote(focusBars(fact.barIds, factSeries.seriesKey), `${factSeries.symbol} ${factSeries.interval}`)),
    [factSeries],
  );
  return (
    <article aria-label="Engine facts" className="space-y-2 rounded-lg border border-ink-700 bg-ink-850 px-3.5 py-3">
      <p className="flex items-center gap-1.5 text-2xs text-ink-300">
        <SparkIcon size={14} className="text-avg" />
        Engine facts
      </p>
      <RichText text={item.description.summary} matcher={matcher} onEvidence={onEvidence} onFact={onFact} />
      {note && <p className="text-2xs text-ink-400">{note}</p>}
      <p className="border-t border-ink-700/70 pt-2 text-2xs text-ink-400">
        Snapshot · <span className="num">{snapshotLabel(item.snapshot)}</span> · {item.snapshot.series.symbol} {item.snapshot.series.interval}
        {item.description.facts.length > 0 && ' · select a highlighted number to see its bars'}
      </p>
    </article>
  );
}

export function ProblemItem({ item, onRetry, busy }: { item: ProblemItemData; onRetry: (item: ProblemItemData) => void; busy: boolean }) {
  return (
    <div className={`rounded-lg border px-3.5 py-2.5 ${item.tone === 'error' ? 'border-fall/40 bg-fall/10' : 'border-ink-700 bg-ink-850'}`}>
      <p className={item.tone === 'error' ? 'text-ink-100' : 'text-ink-300'}>{item.text}</p>
      {(item.retry || item.settings) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {item.retry && (
            <button type="button" disabled={busy} onClick={() => onRetry(item)} className="min-h-8 rounded-md border border-ink-600 px-2.5 text-ink-100 hover:bg-ink-800 disabled:opacity-50">
              Ask again
            </button>
          )}
          {item.settings && (
            <button type="button" onClick={openSettings} className="min-h-8 rounded-md border border-ink-600 px-2.5 text-ink-100 hover:bg-ink-800">
              Open settings
            </button>
          )}
        </div>
      )}
    </div>
  );
}
