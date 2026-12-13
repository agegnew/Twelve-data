import { useState, type ReactNode } from 'react';
import { fmtClock } from '../format.ts';
import { draftQuery, FAMILY_LABEL, LIMITS, normalizeThreshold, parseWholeNumber, ruleKey, type RuleDraft, type RuleFamily } from '../state/ruleModel.ts';
import { activeSource, runRule, setDraft, useWorkspace, verifiedMatchCount } from '../state/workspace.ts';
import { countMatches, ruleSentence, runLabel } from './evidenceFormat.ts';
import { LiveWatch, WatchToggle } from './LiveWatch.tsx';

const field = 'rounded-md border border-ink-700 bg-ink-800 px-2 py-1 text-ink-100 hover:border-ink-600';

type IntField = keyof typeof LIMITS;

/**
 * A whole-number input that keeps the person's text while it is invalid. Only valid values reach the draft, so the
 * last valid value stays applied and the message says so.
 */
function useIntField(key: IntField, applied: number) {
  const { min, max } = LIMITS[key];
  const [text, setText] = useState(String(applied));
  // When the rule is changed elsewhere (restored view, agent result, live-watch toast), show the applied value.
  const [seen, setSeen] = useState(applied);
  if (seen !== applied) {
    setSeen(applied);
    if (parseWholeNumber(text, min, max) !== applied) setText(String(applied));
  }
  const valid = parseWholeNumber(text, min, max) !== null;
  const onChange = (value: string) => {
    setText(value);
    const n = parseWholeNumber(value, min, max);
    if (n === null) return;
    const patch: Partial<RuleDraft> = {};
    patch[key] = n;
    setDraft(patch);
  };
  return { text, valid, onChange };
}

function IntInput(props: { id: string; label: string; f: ReturnType<typeof useIntField> }) {
  const { f } = props;
  return (
    <label className="flex items-center">
      <span className="sr-only">{props.label}</span>
      <input
        id={props.id}
        className={`${field} num w-16 text-right ${f.valid ? '' : 'border-fall'}`}
        inputMode="numeric"
        value={f.text}
        aria-invalid={!f.valid}
        aria-describedby={f.valid ? undefined : `${props.id}-help`}
        onChange={(e) => f.onChange(e.target.value)}
      />
    </label>
  );
}

function DirectionSelect(props: { up: string; down: string }) {
  const direction = useWorkspace((s) => s.draft.direction);
  return (
    <label>
      <span className="sr-only">Direction</span>
      <select className={field} value={direction} onChange={(e) => setDraft({ direction: e.target.value as 'up' | 'down' })}>
        <option value="up">{props.up}</option>
        <option value="down">{props.down}</option>
      </select>
    </label>
  );
}

export function RuleStrip() {
  const draft = useWorkspace((s) => s.draft);
  const result = useWorkspace((s) => s.result);
  const pinned = useWorkspace((s) => s.pinned);
  const pinning = useWorkspace((s) => s.pinning);
  const boot = useWorkspace((s) => s.boot);
  useWorkspace((s) => s.marketVersion);
  const period = useIntField('period', draft.period);
  const intervals = useIntField('intervals', draft.intervals);
  const lookback = useIntField('lookback', draft.lookback);
  const [thresholdText, setThresholdText] = useState(draft.thresholdPct);
  const [seenThreshold, setSeenThreshold] = useState(draft.thresholdPct);
  if (seenThreshold !== draft.thresholdPct) {
    setSeenThreshold(draft.thresholdPct);
    if (normalizeThreshold(thresholdText) !== draft.thresholdPct) setThresholdText(draft.thresholdPct);
  }
  const thresholdValid = normalizeThreshold(thresholdText) !== null;

  const busy = result?.phase === 'preview' || result?.phase === 'verifying';
  const hasBars = (activeSource()?.bars.length ?? 0) > 0;
  const family = draft.family;
  const errors: ReactNode[] = [];
  let fields: ReactNode;

  if (family === 'sma_cross') {
    if (!period.valid) errors.push(<span key="p" id="rule-period-help">Use a whole number from 2 to 500. The last valid length ({draft.period}) is still applied.</span>);
    fields = (
      <>
        <span>Close crosses</span>
        <DirectionSelect up="above" down="below" />
        <span>its</span>
        <IntInput id="rule-period" label="Average length in bars" f={period} />
        <span>-bar average</span>
      </>
    );
  } else if (family === 'return') {
    if (!intervals.valid) errors.push(<span key="i" id="rule-intervals-help">Use a whole number of bars from 1 to 500. The last valid value ({draft.intervals}) is still applied.</span>);
    if (!thresholdValid) errors.push(<span key="t" id="rule-threshold-help">Use a number of 0 or more, like 2.5. The last valid threshold ({draft.thresholdPct}%) is still applied.</span>);
    fields = (
      <>
        <span>Close moves</span>
        <DirectionSelect up="up" down="down" />
        <span>by more than</span>
        <label className="flex items-center gap-1">
          <span className="sr-only">Threshold in percent</span>
          <input
            id="rule-threshold"
            className={`${field} num w-16 text-right ${thresholdValid ? '' : 'border-fall'}`}
            inputMode="decimal"
            value={thresholdText}
            aria-invalid={!thresholdValid}
            aria-describedby={thresholdValid ? undefined : 'rule-threshold-help'}
            onChange={(e) => {
              setThresholdText(e.target.value);
              const v = normalizeThreshold(e.target.value);
              if (v !== null) setDraft({ thresholdPct: v });
            }}
          />
          <span aria-hidden="true">%</span>
        </label>
        <span>over</span>
        <IntInput id="rule-intervals" label="Number of bars" f={intervals} />
        <span>bars</span>
      </>
    );
  } else {
    if (!lookback.valid) errors.push(<span key="l" id="rule-lookback-help">Use a whole number of bars from 1 to 500. The last valid value ({draft.lookback}) is still applied.</span>);
    fields = (
      <>
        <span>Close breaks above the highest high of the previous</span>
        <IntInput id="rule-lookback" label="Number of earlier bars" f={lookback} />
        <span>bars</span>
      </>
    );
  }

  const valid = errors.length === 0;
  const query = draftQuery(draft);

  return (
    <section aria-label="Rule" className="flex flex-col items-start gap-y-2.5">
      <form
        className="flex flex-wrap items-center gap-x-2 gap-y-2 text-ink-300"
        aria-describedby="rule-sentence"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void runRule();
        }}
      >
        <label>
          <span className="sr-only">Rule family</span>
          <select className={`${field} font-medium`} value={family} onChange={(e) => setDraft({ family: e.target.value as RuleFamily })}>
            {(Object.keys(FAMILY_LABEL) as RuleFamily[]).map((k) => (
              <option key={k} value={k}>
                {FAMILY_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        {fields}
        <span>in</span>
        <label>
          <span className="sr-only">Search scope</span>
          <select className={field} value={draft.scope} onChange={(e) => setDraft({ scope: e.target.value as 'visible' | 'loaded' })}>
            <option value="loaded">all loaded bars</option>
            <option value="visible">the visible period</option>
          </select>
        </label>
        <button
          type="submit"
          className="ml-1 rounded-md bg-mark px-3.5 py-1.5 font-medium text-ink-950 hover:brightness-110 disabled:opacity-50"
          disabled={!valid || busy || pinning || boot !== 'ready' || !hasBars}
          title={pinning ? 'Available once the view is pinned' : undefined}
        >
          {busy ? 'Checking…' : runLabel(query)}
        </button>
        <WatchToggle />
        <p id="rule-sentence" className="basis-full text-2xs text-ink-400">
          <span className="sr-only">{valid ? ruleSentence(query) : null}</span>
          {errors.length > 0 && (
            <span className="flex flex-col text-fall" role="alert">
              {errors}
            </span>
          )}
        </p>
      </form>

      <p className="ml-auto text-ink-400" aria-live="polite">
        <RunStatus />
        {pinned && !result && <span>Rules run on the pinned snapshot until you return to live.</span>}
      </p>
      <LiveWatch />
    </section>
  );
}

function RunStatus() {
  const result = useWorkspace((s) => s.result);
  const draft = useWorkspace((s) => s.draft);
  if (!result) return null;
  // The chart keeps showing the last run rule; an edit is applied when it is run.
  const edited = ruleKey(draftQuery(draft)) !== ruleKey(result.query) && <span className="text-warn"> · Rule changed: run it to update the chart</span>;
  if (result.phase === 'preview' || result.phase === 'verifying') {
    const n = result.preview?.matchBarIds.length;
    return <span>{n === undefined ? 'Checking' : `Preview: ${countMatches(result.query, n)}`} · verifying on the server…</span>;
  }
  if (result.phase === 'failed') {
    return (
      <span>
        <span className="text-fall">{result.error ?? 'Check failed.'}</span>
        {edited}
      </span>
    );
  }
  const s = result.evaluation?.summary;
  const snap = result.snapshot;
  const total = verifiedMatchCount(result);
  return (
    <span>
      <span className="text-ink-100">{countMatches(result.query, total)}</span>
      {total > result.evidence.length && <span className="num"> ({result.evidence.length.toLocaleString('en-US')} listed)</span>}
      {s && <span className="num"> in {s.evaluated.toLocaleString('en-US')} checked {s.evaluated === 1 ? 'close' : 'closes'}</span>}
      {snap && <span className="num"> · verified on snapshot {fmtClock(snap.capturedAt)} UTC</span>}
      {edited}
    </span>
  );
}
