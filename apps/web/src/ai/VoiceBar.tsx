// Voice mode surface for Ask Trace: one round control that shows what Trace is doing and what tapping it will do.
import { useEffect } from 'react';
import { currentShapes, useUserDraw } from '../draw/userDraw.ts';
import { MicIcon } from './icons.tsx';
import { PenButton } from './PenButton.tsx';
import { finishListening, interruptAndListen, listen, setVoiceMode, stopVoice, useVoice, type VoicePhase } from './voice.ts';

const LABEL: Record<Exclude<VoicePhase, 'off'>, { status: string; action: string }> = {
  idle: { status: 'Tap to talk', action: 'Start listening' },
  listening: { status: 'Listening', action: 'Send now' },
  thinking: { status: 'Thinking', action: 'Stop' },
  speaking: { status: 'Speaking', action: 'Stop talking and listen' },
};

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function VoiceBar() {
  const phase = useVoice((s) => s.phase);
  const transcript = useVoice((s) => s.transcript);
  const note = useVoice((s) => s.note);
  const penOn = useUserDraw((s) => s.tool === 'pen');
  const drewNew = useUserDraw((s) => s.fresh && currentShapes(s).length > 0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') stopVoice();
      // Space cuts Trace short and listens (like the button), unless the person is typing somewhere.
      else if (e.key === ' ' && !typing(e.target) && useVoice.getState().phase === 'speaking') {
        e.preventDefault();
        interruptAndListen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (phase === 'off') return null;
  const label = LABEL[phase];
  const tap = () => (phase === 'idle' ? listen() : phase === 'listening' ? finishListening() : phase === 'speaking' ? interruptAndListen() : stopVoice());
  const active = phase === 'listening' || phase === 'speaking';

  return (
    <div className="sticky bottom-0 border-t border-ink-700 bg-ink-900 px-4 pb-3 pt-3" aria-label="Voice mode">
      <div className="flex items-center gap-4">
        <div className="relative grid h-14 w-14 shrink-0 place-items-center">
          {phase === 'listening' && (
            <>
              <span className="voice-ring absolute inset-0 rounded-full bg-mark/40" aria-hidden="true" />
              <span className="voice-ring absolute inset-0 rounded-full bg-mark/30 [animation-delay:0.8s]" aria-hidden="true" />
            </>
          )}
          {phase === 'thinking' && <span className="absolute inset-0 animate-spin rounded-full border-2 border-ink-700 border-t-mark motion-reduce:animate-none" aria-hidden="true" />}
          <button
            type="button"
            onClick={tap}
            aria-label={label.action}
            title={label.action}
            className={`relative grid h-12 w-12 place-items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-mark ${
              active ? 'orb' : 'border border-ink-600 bg-ink-800 text-ink-100 hover:border-mark hover:text-mark'
            }`}
          >
            {phase === 'speaking' ? <SpeakingBars /> : phase === 'thinking' ? <span className="h-3 w-3 rounded-[3px] bg-current" aria-hidden="true" /> : <MicIcon size={20} />}
          </button>
        </div>

        <div className="min-w-0 flex-1" aria-live="polite">
          <p className="text-sm font-medium text-ink-100">{phase === 'idle' && drewNew ? 'Tap to talk about your drawing' : label.status}</p>
          <p className={`mt-0.5 line-clamp-2 text-xs ${transcript ? 'text-ink-200' : 'text-ink-400'}`}>
            {transcript
              ? `“${transcript}”`
              : phase === 'speaking'
                ? 'Tap the button or press Space to cut in.'
                : penOn
                  ? 'Draw on the chart, then talk: say "what about this?"'
                  : phase === 'idle'
                    ? 'Use the pen to show Trace what you mean.'
                    : ''}
          </p>
        </div>

        <PenButton size="lg" />

        <div className="flex shrink-0 flex-col items-end gap-1 self-start">
          <button type="button" onClick={() => setVoiceMode(false)} className="rounded px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100">
            Keyboard
          </button>
          {(phase === 'speaking' || phase === 'listening') && (
            <button type="button" onClick={stopVoice} className="rounded px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100" title="Stop and wait for a tap (Esc)">
              Stop
            </button>
          )}
        </div>
      </div>
      {note && (
        <p className="mt-2 text-xs text-warn" role="status">
          {note}
        </p>
      )}
    </div>
  );
}

function SpeakingBars() {
  return (
    <span className="flex h-5 items-center gap-[3px]" aria-hidden="true">
      {[0, 0.15, 0.3, 0.45].map((d, i) => (
        <span key={i} className="voice-bar block h-5 w-[3px] rounded-full bg-current" style={{ animationDelay: `${d}s` }} />
      ))}
    </span>
  );
}
