// The "Agent" tab: connect your own AI agent to this chart (Agent Pen) and see exactly what it sees.
import { useEffect, useState } from 'react';
import { useRailTab } from '../components/RightRail.tsx';
import { useWorkspace } from '../state/workspace.ts';
import { createLink, endLink, refreshEye, resumeLink, usePen } from './livePen.ts';

function ago(iso: string | null, now: number): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 5 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
      className="shrink-0 rounded-md border border-ink-600 px-2 py-1 text-2xs text-ink-200 hover:border-lime hover:text-lime"
    >
      {done ? 'Copied' : label}
    </button>
  );
}

export function AgentPanel() {
  const boot = useWorkspace((s) => s.boot);
  const link = usePen((s) => s.link);
  const status = usePen((s) => s.status);
  const note = usePen((s) => s.note);
  const eye = usePen((s) => s.eye);
  const activity = usePen((s) => s.activity);
  const last = usePen((s) => s.last);
  const tab = useRailTab();
  const [now, setNow] = useState(() => Date.now());
  const [json, setJson] = useState(false);

  useEffect(() => {
    if (boot === 'ready') void resumeLink();
  }, [boot]);

  // While this tab is open, show what the agent would get right now (and keep the "ago" labels fresh).
  useEffect(() => {
    if (tab !== 'agent' || !link) return;
    void refreshEye();
    const t = setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === 'visible') void refreshEye();
    }, 1500);
    return () => clearInterval(t);
  }, [tab, link]);

  const lastAgentAt = eye?.lastAgentAt ?? activity.at(-1)?.at ?? null;
  const agentActive = lastAgentAt !== null && now - Date.parse(lastAgentAt) < 60_000;
  const cmd = link ? `claude mcp add --transport http trace-live "${link.mcpUrl}"` : '';

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
      <section aria-label="Agent Pen" className="rounded-2xl border border-ink-700 bg-ink-950/40 p-4">
        <p className="label-eyebrow">Agent Pen</p>
        <p className="mt-1 text-[13px] leading-5 text-ink-200">Let your own AI agent (Claude Code, Claude Desktop, any MCP client) see this chart, draw on it and change it while you watch.</p>
        {!link ? (
          <>
            <button type="button" onClick={() => void createLink()} disabled={status === 'starting'} className="btn-lime mt-3 rounded-full px-3.5 py-1.5 text-xs font-semibold disabled:opacity-60">
              {status === 'starting' ? 'Creating…' : 'Create private link'}
            </button>
            <p className="mt-2 text-2xs leading-4 text-ink-400">Whoever has the link can see what this tab shows and draw on it for 12 hours. You can end it any time.</p>
          </>
        ) : (
          <div className="mt-3 space-y-2.5">
            <div className="flex items-center gap-2 text-xs">
              <span className={`h-2 w-2 rounded-full ${status === 'live' ? (agentActive ? 'bg-rise' : 'bg-lime') : 'bg-warn'}`} aria-hidden="true" />
              <span className="text-ink-200">
                {status !== 'live' ? 'Connecting this tab…' : agentActive ? `Agent active, ${ago(lastAgentAt, now)}` : lastAgentAt ? `Agent last seen ${ago(lastAgentAt, now)}` : 'Waiting for your agent'}
              </span>
            </div>
            <div>
              <p className="mb-1 text-2xs text-ink-400">MCP server URL</p>
              <div className="flex items-center gap-2">
                <code className="num min-w-0 flex-1 truncate rounded-md bg-ink-900 px-2 py-1.5 text-2xs text-ink-200" title={link.mcpUrl}>
                  {link.mcpUrl}
                </code>
                <Copy text={link.mcpUrl} label="Copy" />
              </div>
            </div>
            <div>
              <p className="mb-1 text-2xs text-ink-400">Claude Code</p>
              <div className="flex items-center gap-2">
                <code className="num min-w-0 flex-1 truncate rounded-md bg-ink-900 px-2 py-1.5 text-2xs text-ink-200" title={cmd}>
                  {cmd}
                </code>
                <Copy text={cmd} label="Copy" />
              </div>
              <p className="mt-1 text-2xs leading-4 text-ink-400">Then ask it: "Look at my Trace chart and mark the key levels."</p>
            </div>
            <div className="flex items-center justify-between pt-1">
              <span className="text-2xs text-ink-400">Ends {new Date(link.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              <button type="button" onClick={() => void endLink()} className="rounded-md px-2 py-1 text-2xs text-fall hover:bg-fall/10">
                End link
              </button>
            </div>
          </div>
        )}
        {note && <p className="mt-2 text-xs text-warn">{note}</p>}
      </section>

      {link && last && now - last.at < 8000 && (
        <p role="status" className="rounded-xl border border-[#338ced]/40 bg-[#338ced]/10 px-3 py-2 text-xs text-ink-100">
          {last.text}
        </p>
      )}

      {link && (
        <section aria-label="What your agent sees" className="rounded-2xl border border-ink-700 bg-ink-950/40 p-4">
          <div className="flex items-center justify-between">
            <p className="label-eyebrow">What your agent sees</p>
            <button type="button" onClick={() => setJson(!json)} aria-pressed={json} className="rounded-md px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100">
              {json ? 'Text' : 'JSON'}
            </button>
          </div>
          <p className="mt-0.5 text-2xs text-ink-400">Exactly what get_view returns now. It updates as you scroll, draw or switch.</p>
          <pre className="num mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-ink-900 p-2.5 text-[11px] leading-4 text-ink-200">
            {!eye ? 'Loading…' : json ? JSON.stringify({ ...eye.structured, visibleBars: `${((eye.structured.visibleBars as unknown[]) ?? []).length} candles` }, null, 2) : eye.text}
          </pre>
        </section>
      )}

      {link && (
        <section aria-label="Agent activity" className="rounded-2xl border border-ink-700 bg-ink-950/40 p-4">
          <p className="label-eyebrow">Agent activity</p>
          {activity.length === 0 ? (
            <p className="mt-1 text-xs text-ink-400">Nothing yet. Connect your agent with the URL above.</p>
          ) : (
            <ul className="mt-1.5 space-y-1.5">
              {[...activity].reverse().slice(0, 15).map((a, i) => (
                <li key={`${a.at}-${i}`} className="flex gap-2 text-xs">
                  <span className="num w-14 shrink-0 text-ink-400">{new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</span>
                  <span className="min-w-0 text-ink-200">
                    <span className="text-[#7fb6f5]">{a.client}</span> {a.summary}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
