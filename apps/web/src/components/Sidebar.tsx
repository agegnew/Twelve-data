// Icon rail on the left: every workspace feature one click away, named in a tooltip on hover and focus.
import type { ReactNode } from 'react';
import { Glyph, ICONS } from './glyphs.tsx';
import { AgentConnectButton } from '../ai/AgentConnect.tsx';
import { openSettings } from '../ai/navigation.ts';
import { setMenuOpen, toggleHud, useIndicators } from '../chart/indicatorStore.ts';
import { setTool, useUserDraw } from '../draw/userDraw.ts';
import { pinView, returnToLive, useWorkspace } from '../state/workspace.ts';
import { openOverlay } from './hotkeys.ts';
import { setFocus, useLayout } from '../state/layout.ts';
import { activeStore, getChart } from '../state/workspace.ts';

async function saveImage(): Promise<void> {
  const chart = getChart();
  const id = activeStore()?.identity;
  if (!chart) return;
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const blob = await chart.snapshotPng(`${id?.symbol ?? ''} ${id?.interval ?? ''} · ${stamp} UTC`);
  if (!blob) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `trace-${(id?.symbol ?? 'chart').replace(/[^A-Za-z0-9]+/g, '-')}-${stamp.replace(/[^0-9]/g, '')}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
import { focusAsk, showRailTab, useRailTab } from './RightRail.tsx';
import { useShareTarget } from './ShareDialog.tsx';

function Item(p: { label: string; icon: string; active?: boolean; disabled?: boolean; onClick: () => void; children?: ReactNode }) {
  return (
    <li className="group relative">
      <button
        type="button"
        aria-label={p.label}
        aria-pressed={p.active}
        disabled={p.disabled}
        onClick={p.onClick}
        className={`relative grid h-10 w-10 place-items-center [@media(max-height:800px)]:h-8 rounded-xl transition-colors disabled:opacity-35 ${
          p.active ? 'bg-lime/12 text-lime' : 'text-ink-400 hover:bg-ink-800 hover:text-ink-100'
        }`}
      >
        {p.active && <span className="absolute -left-2.5 top-2 h-6 w-0.5 rounded-full bg-lime" aria-hidden="true" />}
        <Glyph d={p.icon} />
      </button>
      <span className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-1 text-2xs text-ink-100 opacity-0 shadow-xl transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        {p.label}
      </span>
      {p.children}
    </li>
  );
}

export function Sidebar() {
  const tab = useRailTab();
  const drawing = useUserDraw((s) => s.tool !== 'none');
  const hud = useIndicators((s) => s.hudOpen);
  const indicators = useIndicators((s) => s.menuOpen);
  const pinned = useWorkspace((s) => s.pinned);
  const pinning = useWorkspace((s) => s.pinning);
  const shareTarget = useShareTarget();
  const focus = useLayout((s) => s.focus);

  return (
    <nav aria-label="Workspace" className="flex min-h-0 w-16 shrink-0 flex-col items-center gap-1 pb-3 pt-1 max-md:hidden [@media(max-height:600px)]:overflow-y-auto [@media(max-height:600px)]:[scrollbar-width:none]">
      <ul className="flex flex-col items-center gap-1">
        <Item label="Chart" icon={ICONS.chart} onClick={() => document.querySelector<HTMLElement>('[aria-roledescription="interactive price chart"]')?.focus()} />
        <Item label="Ask Trace (/)" icon={ICONS.copilot} active={tab === 'ask'} onClick={focusAsk} />
        <Item label="Signals and evidence" icon={ICONS.signals} active={tab === 'evidence'} onClick={() => showRailTab('evidence')} />
        <Item label="Agent Pen: let your AI agent draw here" icon={ICONS.agentPen} active={tab === 'agent'} onClick={() => showRailTab('agent')} />
        <Item label="Indicators (I)" icon={ICONS.indicators} active={indicators} onClick={() => setMenuOpen(!indicators)} />
        <Item label="Draw on the chart (Shift+B)" icon={ICONS.draw} active={drawing} onClick={() => setTool(drawing ? 'none' : 'pen')} />
      </ul>
      <span className="my-2 h-px w-7 bg-ink-700 [@media(max-height:800px)]:my-1" aria-hidden="true" />
      <ul className="flex flex-col items-center gap-1">
        <Item
          label={pinned ? 'Return to live' : 'Pin a snapshot of this view'}
          icon={ICONS.pin}
          active={!!pinned}
          disabled={pinning}
          onClick={() => void (pinned ? returnToLive() : pinView())}
        />
        <Item label={shareTarget ? 'Share a read-only link' : 'Share (pin a snapshot first)'} icon={ICONS.share} disabled={!shareTarget} onClick={() => openOverlay('share')} />
        <li className="group relative">
          <AgentConnectButton variant="rail" />
          <span className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-lg border border-ink-700 bg-ink-900 px-2.5 py-1 text-2xs text-ink-100 opacity-0 shadow-xl transition-opacity group-hover:opacity-100">
            Use with agents (API and MCP)
          </span>
        </li>
        <Item label="Save chart image" icon={ICONS.camera} onClick={() => void saveImage()} />
        <Item label={focus ? 'Show Trace Intelligence' : 'Focus on the chart'} icon={ICONS.focus} active={focus} onClick={() => setFocus(!focus)} />
        <Item label="Speed (P)" icon={ICONS.speed} active={hud} onClick={() => toggleHud()} />
      </ul>
      <ul className="mt-auto flex flex-col items-center gap-1">
        <Item label="Keyboard shortcuts (?)" icon={ICONS.help} onClick={() => openOverlay('shortcuts')} />
        <Item label="Settings (,)" icon={ICONS.settings} onClick={openSettings} />
      </ul>
    </nav>
  );
}
