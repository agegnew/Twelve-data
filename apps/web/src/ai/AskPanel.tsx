// "Ask Trace": questions about the chart in plain English, answered by the chosen model using engine tools only.
// Without a provider it still offers the engine's own description of the chart ("Explain with engine facts").
import { EchoesCard } from './echoes.tsx';
import { useEffect, useRef, useState } from 'react';
import { fmtClock } from '../format.ts';
import { useWorkspace } from '../state/workspace.ts';
import { ask, clearThread, explainWithFacts, MAX_MESSAGE, stopAsking, useAsk, useThread, type ChatItem, type Pending } from './askStore.ts';
import { isConfigured, loadAiSettings, useAiSettings } from './aiStore.ts';
import { prefersReducedMotion, useNow } from './hooks.ts';
import { CheckIcon, SparkIcon } from './icons.tsx';
import { openSettings } from './navigation.ts';
import { MicIcon } from './icons.tsx';
import { VoiceBar } from './VoiceBar.tsx';
import { PenButton } from './PenButton.tsx';
import { ActiveAnalysis, MarketStructure } from './Intelligence.tsx';
import { currentShapes, useUserDraw } from '../draw/userDraw.ts';
import { setVoiceMode, useVoice } from './voice.ts';
import { PROVIDER_INFO } from './providers.ts';
import { AnswerItem, FactsItem, ProblemItem, QuestionItem } from './TurnView.tsx';

const ACTIONS: Array<{ title: string; hint: string; q: string; icon: string }> = [
  { title: 'Read the chart', hint: 'Trend, momentum, what matters', q: "What's this chart doing right now?", icon: 'M3 17l5-6 4 3 6-8' },
  { title: 'Draw key levels', hint: 'Support and resistance', q: 'Draw the key support and resistance levels.', icon: 'M3 7h18M3 15h18' },
  { title: 'Circle the big moves', hint: 'Spikes, drops, wide candles', q: 'Circle the biggest moves on this chart and tell me what they mean.', icon: 'M12 4a8 6 0 1 0 0.01 0' },
  { title: 'Game plan', hint: 'What to watch next', q: 'What would make you bullish or bearish from here? Mark it on the chart.', icon: 'M5 12l4 4 10-10' },
];

// The shell dispatches 'trace:focus-ask' on '/', possibly in the same tick it switches the rail to this panel, before
// the panel has mounted. Remember the request briefly so a panel that mounts right after still takes focus.
let focusRequestedAt = 0;
let focusHandler: (() => void) | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('trace:focus-ask', () => {
    focusRequestedAt = performance.now();
    focusHandler?.();
  });
}

const btnPrimary = 'min-h-9 rounded-full bg-mark px-4 font-medium text-ink-950 transition-colors hover:bg-[#d6f98f] disabled:opacity-40';
const btnSecondary = 'min-h-9 rounded-md border border-ink-600 px-3 text-ink-100 hover:bg-ink-800 disabled:opacity-50';

function announcementFor(item: ChatItem): string | null {
  switch (item.kind) {
    case 'answer': {
      const c = item.response.numberCheck;
      const check = c && c.total > 0 ? ` Numbers that match engine results or your question: ${c.verified} of ${c.total}.` : '';
      return item.response.status === 'unavailable' ? 'The answer is incomplete: the AI provider stopped.' : `Trace answered.${check}`;
    }
    case 'facts':
      return 'Engine facts are ready.';
    case 'problem':
      return item.text;
    default:
      return null;
  }
}

function PendingView({ p, modelName }: { p: Pending; modelName: string | null }) {
  const now = useNow(1000);
  const secs = Math.max(0, Math.floor((now - p.startedAt) / 1000));
  const bound = p.phase !== 'snapshot';
  const second = p.kind === 'facts' ? 'Computing engine facts…' : `Reading the snapshot and asking ${modelName ?? 'the model'}…`;
  return (
    <div className="space-y-2.5 rounded-lg border border-ink-700 bg-ink-850 px-3.5 py-3" aria-busy="true">
      <ol className="space-y-1.5 text-ink-300" aria-live="polite">
        <li className="flex items-center gap-2">
          {bound ? <CheckIcon size={14} className="text-rise" /> : <span className="h-3.5 w-3.5 animate-pulse rounded-full bg-mark/60" aria-hidden="true" />}
          {bound && p.snapshotCapturedAt ? <span className="num">Snapshot · captured {fmtClock(p.snapshotCapturedAt)} UTC</span> : 'Capturing snapshot…'}
        </li>
        {bound && (
          <li className="flex items-center gap-2">
            <span className="h-3.5 w-3.5 animate-pulse rounded-full bg-mark/60" aria-hidden="true" />
            <span>{second}</span>
          </li>
        )}
      </ol>
      <div className="space-y-1.5" aria-hidden="true">
        <div className="h-3 w-11/12 animate-pulse rounded bg-ink-800" />
        <div className="h-3 w-4/5 animate-pulse rounded bg-ink-800" />
        <div className="h-3 w-2/3 animate-pulse rounded bg-ink-800" />
      </div>
      <p className="num text-2xs text-ink-400" aria-hidden="true">
        {secs} s{p.kind === 'ask' ? ' · the model can make at most 3 engine calls' : ''}
      </p>
    </div>
  );
}

function FactsButton({ disabled, className }: { disabled: boolean; className?: string }) {
  return (
    <button type="button" disabled={disabled} onClick={() => void explainWithFacts()} className={`inline-flex items-center gap-1.5 ${className ?? btnSecondary}`}>
      <SparkIcon size={14} className="text-avg" />
      Explain with engine facts
    </button>
  );
}

export function AskPanel() {
  const investigationId = useWorkspace((s) => s.investigation?.id ?? null);
  const boot = useWorkspace((s) => s.boot);
  const thread = useThread(investigationId);
  const pending = useAsk((s) => s.pending);
  const voiceOn = useVoice((s) => s.phase !== 'off');
  // Leaving the panel ends a voice conversation, so nothing keeps listening or talking out of sight.
  useEffect(() => () => setVoiceMode(false), []);
  const aiPhase = useAiSettings((s) => s.phase);
  const settings = useAiSettings((s) => s.settings);
  const configured = isConfigured(settings);
  const [text, setText] = useState('');
  const [announce, setAnnounce] = useState('');
  const composer = useRef<HTMLTextAreaElement>(null);
  const primaryAction = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const seenLength = useRef(thread.length);

  useEffect(() => {
    if (boot === 'ready') void loadAiSettings();
  }, [boot]);

  useEffect(() => {
    const focus = () => (composer.current ?? primaryAction.current)?.focus();
    focusHandler = focus;
    if (performance.now() - focusRequestedAt < 1000) focus();
    return () => {
      if (focusHandler === focus) focusHandler = null;
    };
  }, []);

  // Announce only items that arrive while the panel is open, never the restored history.
  useEffect(() => {
    if (thread.length > seenLength.current) {
      const last = thread[thread.length - 1];
      const msg = last ? announcementFor(last) : null;
      if (msg) setAnnounce(msg);
    }
    seenLength.current = thread.length;
  }, [thread]);

  // New questions and progress scroll to the bottom; a new answer scrolls to where it starts, so long answers are read
  // from the top rather than landing on their last line.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
    const last = thread[thread.length - 1];
    const items = el.querySelectorAll<HTMLElement>('[data-chat-item]');
    const node = items[items.length - 1];
    if (!pending && node && last && (last.kind === 'answer' || last.kind === 'facts')) {
      const top = el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
      el.scrollTo({ top: Math.min(top, el.scrollHeight), behavior });
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior });
    // Only arrivals matter here, not every re-render of the thread array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread.length, pending?.phase]);

  const busy = pending !== null;
  const tooLong = text.trim().length > MAX_MESSAGE;
  const canSend = configured && !busy && !!text.trim() && !tooLong && boot === 'ready';
  const modelName = configured ? settings.model : null;

  const send = (q: string) => {
    const question = q.trim();
    if (!question || question.length > MAX_MESSAGE || busy || !configured) return;
    setText('');
    if (composer.current) composer.current.style.height = '';
    void ask(question);
  };

  const onRetry = (item: Extract<ChatItem, { kind: 'problem' }>) => {
    if (item.retry) void ask(item.retry, { afterConflict: item.code === 'STALE_VIEW_REVISION' });
  };

  const empty = thread.length === 0 && !pending;
  const settingsKnown = aiPhase === 'ready' || aiPhase === 'unavailable' || aiPhase === 'error';

  return (
    // Below lg the rail sits under the chart in a page that scrolls; a floor keeps the conversation readable there even
    // when the rail row itself is given no height.
    <section aria-label="Ask Trace" className="flex h-full min-h-0 flex-1 flex-col max-lg:min-h-96">
      <div className="flex items-center gap-2 px-4 pt-2.5 pb-1">
        {configured ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-ink-700 px-2 py-0.5 text-2xs text-ink-300" title={`${PROVIDER_INFO[settings.provider].label} · ${settings.model}`}>
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rise" aria-hidden="true" />
            <span className="truncate">
              {PROVIDER_INFO[settings.provider].short} · <span className="font-code">{settings.model}</span>
            </span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 rounded-md border border-ink-700 px-2 py-0.5 text-2xs text-ink-400">
            <span className="h-1.5 w-1.5 rounded-full bg-ink-400" aria-hidden="true" />
            {settingsKnown ? 'Not connected' : 'Checking AI settings…'}
          </span>
        )}
        <button type="button" onClick={openSettings} className="shrink-0 rounded px-1 text-2xs text-mark hover:underline">
          Settings
        </button>
        {thread.length > 0 && investigationId && (
          <button type="button" disabled={busy} onClick={() => clearThread(investigationId)} className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100 disabled:opacity-50">
            Clear
          </button>
        )}
      </div>

      <div ref={scroller} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
        <MarketStructure />
        <EchoesCard />
        <ActiveAnalysis />
        {empty &&
          (settingsKnown || configured ? (
            <CopilotHome
              configured={configured}
              ready={boot === 'ready'}
              unavailable={aiPhase === 'unavailable'}
              onAsk={send}
              onTalk={() => setVoiceMode(true)}
              primaryAction={primaryAction}
            />
          ) : (
            <div className="space-y-2" aria-hidden="true">
              <div className="h-4 w-3/4 animate-pulse rounded bg-ink-800" />
              <div className="h-3 w-full animate-pulse rounded bg-ink-800" />
              <div className="h-3 w-5/6 animate-pulse rounded bg-ink-800" />
            </div>
          ))}

        {thread.map((item) => (
          <div key={item.id} data-chat-item="">
            {item.kind === 'question' ? (
              <QuestionItem text={item.text} />
            ) : item.kind === 'answer' ? (
              <AnswerItem item={item} />
            ) : item.kind === 'facts' ? (
              <FactsItem item={item} />
            ) : (
              <ProblemItem item={item} onRetry={onRetry} busy={busy} />
            )}
          </div>
        ))}
        {pending && pending.investigationId === investigationId && <PendingView p={pending} modelName={modelName} />}
      </div>

      <p className="sr-only" aria-live="polite">
        {announce}
      </p>

      {configured && voiceOn ? (
        <VoiceBar />
      ) : configured ? (
        <form
          className="sticky bottom-0 px-3 pb-3 pt-2"
          onSubmit={(e) => {
            e.preventDefault();
            send(text);
          }}
        >
          <label htmlFor="ask-trace-input" className="sr-only">
            Ask Trace about this chart
          </label>
          <DrawingPrompts disabled={busy || boot !== 'ready'} onAsk={send} />
          <div className={`rounded-2xl border bg-ink-950/60 p-1.5 transition-colors focus-within:border-mark/50 ${tooLong ? 'border-fall' : 'border-ink-700'}`}>
          <textarea
            ref={composer}
            id="ask-trace-input"
            rows={2}
            value={text}
            placeholder="Ask anything about this market…"
            aria-describedby="ask-trace-hint"
            aria-invalid={tooLong}
            onChange={(e) => {
              setText(e.target.value);
              const el = e.target;
              el.style.height = 'auto';
              el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send(text);
              }
            }}
            className="block max-h-42 w-full resize-none bg-transparent px-2.5 py-1.5 text-ink-100 placeholder:text-ink-400 focus:outline-none focus-visible:outline-none"
          />
          <div className="mt-1 flex items-center gap-1.5">
            <FactsButton disabled={busy || boot !== 'ready'} className="min-h-8 rounded-md px-2 text-2xs text-ink-300 hover:bg-ink-800 hover:text-ink-100 disabled:opacity-50" />
            <span id="ask-trace-hint" className={`num ml-auto text-right text-2xs ${tooLong ? 'text-fall' : 'text-warn'}`}>
              {text.length >= 1600 ? `${text.trim().length.toLocaleString('en-US')} / ${MAX_MESSAGE.toLocaleString('en-US')}` : null}
            </span>
            <PenButton />
            <button
              type="button"
              onClick={() => setVoiceMode(true)}
              disabled={busy || boot !== 'ready'}
              title="Talk to Trace"
              aria-label="Talk to Trace"
              className="orb grid h-9 w-9 place-items-center rounded-full transition-transform hover:scale-105 disabled:opacity-50"
            >
              <MicIcon size={16} />
            </button>
            {pending?.kind === 'ask' ? (
              <button type="button" onClick={stopAsking} className={btnSecondary}>
                Stop
              </button>
            ) : (
              <button type="submit" disabled={!canSend} className={btnPrimary}>
                Send
              </button>
            )}
          </div>
          </div>
        </form>
      ) : (
        thread.length > 0 &&
        settingsKnown &&
        aiPhase !== 'unavailable' && (
          <div className="flex flex-wrap items-center gap-2 border-t border-ink-700 bg-ink-900 px-4 py-3">
            <span className="text-ink-300">Connect an AI provider to ask questions.</span>
            <button ref={primaryAction} type="button" onClick={openSettings} className={btnSecondary}>
              Open settings
            </button>
            <FactsButton disabled={busy || boot !== 'ready'} className="min-h-9 rounded-md px-2 text-ink-300 hover:bg-ink-800 hover:text-ink-100 disabled:opacity-50" />
          </div>
        )
      )}
    </section>
  );
}

function CopilotHome(p: {
  configured: boolean;
  ready: boolean;
  unavailable: boolean;
  onAsk: (q: string) => void;
  onTalk: () => void;
  primaryAction: React.RefObject<HTMLButtonElement | null>;
}) {
  return (
    <div className="flex flex-col items-center pt-2 text-center">
      <button
        type="button"
        onClick={p.configured ? p.onTalk : openSettings}
        disabled={p.configured && !p.ready}
        aria-label={p.configured ? 'Talk to Trace' : 'Connect an AI provider'}
        className="orb orb-breathe grid h-16 w-16 place-items-center rounded-full transition-transform hover:scale-105 disabled:opacity-60"
      >
        <MicIcon size={30} />
      </button>
      <h2 className="mt-3 text-[15px] font-semibold tracking-tight text-ink-100">{p.configured ? 'Talk to Trace' : 'Connect your AI'}</h2>
      <p className="mt-1 max-w-72 text-ink-400">
        {p.configured ? 'Ask out loud or type. Trace answers and marks the chart.' : p.unavailable ? 'AI is off on this server.' : 'Add your own key to ask Trace about this chart.'}
      </p>
      {!p.configured && !p.unavailable && (
        <button ref={p.primaryAction} type="button" onClick={openSettings} className={`${btnPrimary} mt-4`}>
          Connect AI
        </button>
      )}
      {p.configured && (
        <ul className="mt-4 grid w-full grid-cols-2 gap-2 text-left" aria-label="Quick actions">
          {ACTIONS.map((a) => (
            <li key={a.title}>
              <button
                type="button"
                disabled={!p.ready}
                onClick={() => p.onAsk(a.q)}
                className="group flex h-full w-full flex-col gap-1.5 rounded-xl border border-ink-700 bg-ink-850 p-3 transition-colors hover:border-mark/50 hover:bg-ink-800 disabled:opacity-50"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="text-mark">
                  <path d={a.icon} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="font-medium text-ink-100">{a.title}</span>
                <span className="text-2xs text-ink-400">{a.hint}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-5">
        <FactsButton disabled={!p.ready} />
      </div>
    </div>
  );
}

const DRAWING_QUESTIONS = [
  { label: 'Bullish or bearish?', q: 'Look at what I just drew. Is this bullish or bearish?' },
  { label: 'Is this a good zone?', q: 'Is what I just drew a real zone or level? Would it hold?' },
  { label: 'What if it breaks?', q: 'What happens if price breaks what I just drew?' },
];

/** After the person draws, one tap asks Copilot about the drawing. */
function DrawingPrompts({ disabled, onAsk }: { disabled: boolean; onAsk: (q: string) => void }) {
  const fresh = useUserDraw((s) => s.fresh && currentShapes(s).length > 0);
  if (!fresh) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-1.5" aria-label="Ask about your drawing">
      {DRAWING_QUESTIONS.map((d) => (
        <button
          key={d.label}
          type="button"
          disabled={disabled}
          onClick={() => onAsk(d.q)}
          className="rounded-full border border-mark/35 bg-mark/10 px-3 py-1 text-2xs font-medium text-ink-100 transition-colors hover:bg-mark/20 disabled:opacity-50"
        >
          {d.label}
        </button>
      ))}
    </div>
  );
}
