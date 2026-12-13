// Full settings page (/settings): AI analyst, Connect an agent, Data. Escape or "Back to chart" returns to the
// workspace, which keeps its state because the chart route is only hidden, not rebuilt from scratch.
import { useEffect, useRef, type ReactNode } from 'react';
import { AgentConnectBlocks } from './AgentConnect.tsx';
import { AiAnalystSettings } from './AiAnalystSettings.tsx';
import { PhoneSettings } from '../phone/PhoneSettings.tsx';
import { DataSettings } from './DataSettings.tsx';
import { ArrowLeftIcon } from './icons.tsx';

const SECTIONS = [
  { id: 'settings-ai', title: 'AI analyst' },
  { id: 'settings-agents', title: 'Connect an agent' },
  { id: 'settings-phone', title: 'Phone calls' },
  { id: 'settings-data', title: 'Data' },
] as const;

function Section({ id, title, intro, children }: { id: string; title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-20 border-t border-ink-700 pt-8">
      <h2 id={`${id}-h`} tabIndex={-1} className="text-[17px] font-semibold tracking-tight text-ink-100 outline-none">
        {title}
      </h2>
      <p className="mt-1 max-w-prose text-ink-400">{intro}</p>
      <div className="mt-5">{children}</div>
    </section>
  );
}

export function SettingsPage({ onClose }: { onClose: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    heading.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Inner widgets (model list, remove confirmation, popovers) handle Escape first and mark it handled.
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    // The shell's fixed wrapper is the scroll container; a second one here would give two scrollbars and unstick the header.
    <div className="min-h-full bg-ink-950">
      <header className="sticky top-0 z-20 border-b border-ink-700 bg-ink-900">
        <div className="mx-auto flex max-w-3xl items-center gap-4 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-9 items-center gap-2 rounded-md border border-ink-600 px-3 text-ink-100 hover:bg-ink-800"
          >
            <ArrowLeftIcon />
            Back to chart
            <kbd className="ml-1 rounded border border-ink-600 px-1 font-sans text-2xs text-ink-400">Esc</kbd>
          </button>
          <h1 ref={heading} tabIndex={-1} className="text-[17px] font-semibold tracking-tight text-ink-100 outline-none">
            Settings
          </h1>
        </div>
      </header>

      <div className="mx-auto max-w-3xl space-y-10 px-5 pb-16 pt-6">
        <nav aria-label="Settings sections" className="flex flex-wrap gap-x-5 gap-y-1">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`} className="py-1 text-ink-300 hover:text-ink-100 hover:underline" onClick={(e) => {
              // No hash navigation: extra history entries would make Back (and closeSettings) land on /settings again.
              e.preventDefault();
              document.getElementById(s.id)?.scrollIntoView({ block: 'start' });
              document.getElementById(`${s.id}-h`)?.focus({ preventScroll: true });
            }}>
              {s.title}
            </a>
          ))}
        </nav>

        <Section
          id="settings-ai"
          title="AI analyst"
          intro="Ask Trace answers questions about the chart with a model you choose. The model never does the arithmetic: every number in an answer comes from the Trace engine and links to the bars behind it."
        >
          <AiAnalystSettings />
        </Section>

        <Section
          id="settings-agents"
          title="Connect an agent"
          intro="Other AI agents can read the chart you are looking at through a public, read-only API. These commands point at this server and the series selected on the chart."
        >
          <AgentConnectBlocks idPrefix="settings-agents" />
        </Section>

        <Section
          id="settings-phone"
          title="Phone calls"
          intro="Trace can phone you when a price alert triggers, or at a time you choose, even with this tab closed. Ask in the conversation (“call me if it breaks the high”) or tap the phone beside any level."
        >
          <PhoneSettings />
        </Section>

        <Section id="settings-data" title="Data" intro="Where the prices on the chart come from and how they arrive.">
          <DataSettings />
        </Section>
      </div>
    </div>
  );
}
