import { useRef, useSyncExternalStore, type KeyboardEvent } from 'react';
import { AskPanel } from '../ai/AskPanel.tsx';
import { AgentPanel } from '../agent/AgentPanel.tsx';
import { useWorkspace, verifiedMatchCount } from '../state/workspace.ts';
import { EvidenceInspector } from './EvidenceInspector.tsx';
import { RuleStrip } from './RuleStrip.tsx';
import { setFocus, useLayout } from '../state/layout.ts';
import { Glyph, ICONS } from './glyphs.tsx';
import { SHELL_EVENTS } from './hotkeys.ts';
import { ResultsPanel } from './ResultsPanel.tsx';

export type RailTab = 'evidence' | 'ask' | 'agent';
const TABS: Array<{ id: RailTab; label: string }> = [
  { id: 'ask', label: 'Copilot' },
  { id: 'evidence', label: 'Signals' },
  { id: 'agent', label: 'Agent' },
];
const STORAGE_KEY = 'trace.rail.tab.v2';

function readStored(): RailTab {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'evidence' || v === 'agent' ? v : 'ask';
  } catch {
    return 'ask';
  }
}

let tab: RailTab = readStored();
const listeners = new Set<() => void>();

export function showRailTab(next: RailTab): void {
  if (useLayout.getState().focus) setFocus(false); // asking for the rail ends focus mode
  if (next === tab) return;
  tab = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Private browsing can refuse storage; the choice simply is not remembered.
  }
  for (const fn of listeners) fn();
}

/** "/" shortcut: shows Ask Trace, then asks the panel to focus its input once it is visible. */
export function focusAsk(): void {
  showRailTab('ask');
  requestAnimationFrame(() => window.dispatchEvent(new Event(SHELL_EVENTS.focusAsk)));
}

export function useRailTab(): RailTab {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => tab,
    () => 'evidence',
  );
}

/** Side panel: evidence for the current rule result, and the Ask Trace analyst. Both stay mounted so neither loses state. */
export function RightRail() {
  const active = useRailTab();
  const result = useWorkspace((s) => s.result);
  const refs = useRef<Partial<Record<RailTab, HTMLButtonElement | null>>>({});
  const matches = result?.phase === 'verified' ? verifiedMatchCount(result) : null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === active);
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (i + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    const id = TABS[next]!.id;
    showRailTab(id);
    refs.current[id]?.focus();
  };

  return (
    <aside aria-label="Copilot, signals and agent" className="card copilot-glow flex min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-start gap-2 px-4 pb-1 pt-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-[15px] font-semibold tracking-[-0.01em] text-ink-100">
            <span className="text-lime">
              <Glyph d={ICONS.copilot} size={16} />
            </span>
            Trace Intelligence
          </h2>
          <p className="text-2xs text-ink-400">Your AI market analyst</p>
        </div>
      <div role="tablist" aria-label="Side panel" className="seg ml-auto shrink-0" onKeyDown={onKeyDown}>
        {TABS.map((t) => {
          const selected = t.id === active;
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[t.id] = el;
              }}
              id={`rail-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`rail-panel-${t.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => showRailTab(t.id)}
              className={`flex h-7 items-center gap-1.5 rounded-[0.55rem] px-2.5 text-[13px] font-medium transition-colors ${
                selected ? 'seg-on' : 'text-ink-400 hover:text-ink-100'
              }`}
            >
              {t.label}
              {t.id === 'evidence' && matches !== null && (
                <span className="num rounded bg-ink-800 px-1.5 text-2xs text-ink-300" aria-label={`${matches} matches`}>
                  {matches.toLocaleString('en-US')}
                </span>
              )}
              {t.id === 'ask' && (
                <kbd className="hidden" aria-hidden="true">
                  /
                </kbd>
              )}
            </button>
          );
        })}
      </div>
      </div>
      <div
        role="tabpanel"
        id="rail-panel-evidence"
        aria-labelledby="rail-tab-evidence"
        hidden={active !== 'evidence'}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        <div className="border-b border-ink-800/70 px-4 py-3">
          <RuleStrip />
        </div>
        <ResultsPanel />
        <EvidenceInspector />
      </div>
      <div role="tabpanel" id="rail-panel-agent" aria-labelledby="rail-tab-agent" hidden={active !== 'agent'} className="flex min-h-0 flex-1 flex-col">
        <AgentPanel />
      </div>
      <div role="tabpanel" id="rail-panel-ask" aria-labelledby="rail-tab-ask" hidden={active !== 'ask'} className="flex min-h-0 flex-1 flex-col">
        <AskPanel />
      </div>
    </aside>
  );
}
