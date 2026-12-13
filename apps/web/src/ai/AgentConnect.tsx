// "Use with agents": how an external agent reads the chart on screen (curl, MCP, llms.txt), as a header popover and as
// a settings section. The commands point at this origin and the series currently selected.
import { useEffect, useId, useRef, useState } from 'react';
import { activeStore, useWorkspace } from '../state/workspace.ts';
import { agentLinks } from './agentLinks.ts';
import { isAbort } from './aiApi.ts';
import { CopyBlock } from './CopyBlock.tsx';
import { useFocusTrap } from './hooks.ts';
import { BracesIcon, ExternalIcon } from './icons.tsx';

type Preview = { phase: 'idle' } | { phase: 'loading' } | { phase: 'ok'; text: string } | { phase: 'error'; message: string };

const NOT_DEPLOYED = 'This endpoint is not available on this server yet.';

/** Fetches what an agent would read, without cookies, to show the endpoint really is public. */
async function fetchPreview(url: string, signal: AbortSignal): Promise<Preview> {
  try {
    const res = await fetch(url, { headers: { accept: 'text/plain' }, credentials: 'omit', signal });
    const body = await res.text();
    if (res.status === 404) return { phase: 'error', message: NOT_DEPLOYED };
    if (!res.ok) return { phase: 'error', message: `The endpoint answered HTTP ${res.status}.` };
    if (/^\s*</.test(body)) return { phase: 'error', message: NOT_DEPLOYED };
    return { phase: 'ok', text: body.length > 6000 ? `${body.slice(0, 6000)}\n…` : body };
  } catch (err) {
    if (isAbort(err)) throw err;
    return { phase: 'error', message: 'Trace could not be reached.' };
  }
}

function PreviewResponse({ url }: { url: string }) {
  const [preview, setPreview] = useState<Preview>({ phase: 'idle' });
  const ac = useRef<AbortController | null>(null);
  useEffect(() => () => ac.current?.abort(), []);
  useEffect(() => {
    ac.current?.abort();
    setPreview({ phase: 'idle' });
  }, [url]);

  const load = async () => {
    ac.current?.abort();
    const ctl = new AbortController();
    ac.current = ctl;
    setPreview({ phase: 'loading' });
    try {
      setPreview(await fetchPreview(url, ctl.signal));
    } catch {
      // Aborted: a newer request or unmount owns the state now.
    }
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => void load()}
        disabled={preview.phase === 'loading'}
        className="min-h-8 rounded-md border border-ink-600 px-2.5 text-ink-300 hover:bg-ink-800 hover:text-ink-100 disabled:opacity-60"
      >
        {preview.phase === 'loading' ? 'Loading…' : preview.phase === 'ok' ? 'Refresh preview' : 'Preview the text'}
      </button>
      {/* The live region carries a short status; the preview itself is too long to announce. */}
      <div aria-live="polite" className="text-2xs">
        {preview.phase === 'ok' && <span className="sr-only">Preview loaded.</span>}
        {preview.phase === 'error' && <p className="text-warn">{preview.message}</p>}
      </div>
      {preview.phase === 'ok' && (
        <pre
          className="max-h-52 overflow-y-auto whitespace-pre-wrap rounded-md border border-ink-700 bg-ink-950 px-3 py-2 font-code text-2xs leading-5 text-ink-300 [overflow-wrap:anywhere]"
          tabIndex={0}
          aria-label="Response preview"
        >
          {preview.text}
        </pre>
      )}
    </div>
  );
}

/** The copy blocks, shared by the popover and Settings → Connect an agent. */
export function AgentConnectBlocks({ idPrefix }: { idPrefix: string }) {
  const seriesKey = useWorkspace((s) => s.seriesKey);
  useWorkspace((s) => s.statusVersion);
  useWorkspace((s) => s.marketVersion);
  const identity = activeStore()?.identity ?? null;
  const links = agentLinks(location.origin, seriesKey);
  const name = identity ? `${identity.symbol} ${identity.interval}` : 'this chart';

  return (
    <div className="space-y-4">
      {links.curl ? (
        <CopyBlock
          id={`${idPrefix}-curl`}
          label={`Read ${name} as text`}
          hint="Public and read-only: the latest 100 bars, the average and the crossings, written for a model."
          value={links.curl}
        />
      ) : (
        <p className="text-ink-400">The command for the current chart appears here once a series has loaded.</p>
      )}
      <CopyBlock id={`${idPrefix}-mcp`} label="Add Trace to Claude Code as an MCP server" hint="Read-only chart tools over HTTP." value={links.mcp} />
      <CopyBlock id={`${idPrefix}-llms`} label="Instructions for agents (llms.txt)" hint="What Trace is, its endpoints and how to read its numbers." value={links.llms} />
      {links.jsonUrl && links.textUrl && (
        <div className="flex flex-wrap items-start gap-3">
          <a
            href={links.jsonUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-ink-600 px-2.5 text-ink-100 hover:bg-ink-800"
          >
            Open JSON <ExternalIcon size={14} className="text-ink-400" />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
          <PreviewResponse url={links.textUrl} />
        </div>
      )}
    </div>
  );
}

/** Header button opening the "Use with agents" popover. */
export function AgentConnectButton({ variant = 'header' }: { variant?: 'header' | 'rail' } = {}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(panel, open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && !panel.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        aria-label={variant === 'rail' ? 'Use with agents' : undefined}
        className={
          variant === 'rail'
            ? `grid h-10 w-10 place-items-center rounded-xl transition-colors ${open ? 'bg-lime/12 text-lime' : 'text-ink-400 hover:bg-ink-800 hover:text-ink-100'}`
            : `inline-flex items-center gap-2 rounded-md border px-3 py-1.5 hover:bg-ink-800 ${open ? 'border-mark/60 bg-ink-800 text-ink-100' : 'border-ink-600 text-ink-100'}`
        }
      >
        <BracesIcon className={variant === 'rail' ? '' : 'text-mark'} />
        {variant === 'header' && <span className="max-sm:sr-only">Use with agents</span>}
      </button>
      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          onBlur={(e) => {
            // Focus moved elsewhere by a shortcut (e.g. "/" focuses Ask Trace): close instead of lingering behind it.
            const next = e.relatedTarget as Node | null;
            if (next && !panel.current?.contains(next) && !button.current?.contains(next)) setOpen(false);
          }}
          className={`z-50 whitespace-normal rounded-lg border border-ink-700 bg-ink-900 p-4 text-left shadow-2xl shadow-black/50 outline-none max-sm:fixed max-sm:inset-x-3 max-sm:top-16 max-sm:max-h-[calc(100dvh-5rem)] max-sm:overflow-y-auto sm:absolute ${variant === 'rail' ? 'sm:left-full sm:bottom-0 sm:ml-3' : 'sm:right-0 sm:top-full sm:mt-2'} sm:max-h-[calc(100dvh-6rem)] sm:w-[28rem] sm:overflow-y-auto overflow-x-hidden`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[15px] font-medium text-ink-100">
                Use this chart with agents
              </h2>
              <p className="mt-0.5 text-ink-400">Agents read the same bars, averages and crossings you see, through a read-only API.</p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="-mr-1 -mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-400 hover:bg-ink-800 hover:text-ink-100"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M3 3l8 8M11 3l-8 8" />
              </svg>
            </button>
          </div>
          <div className="mt-4">
            <AgentConnectBlocks idPrefix="agent-pop" />
          </div>
        </div>
      )}
    </div>
  );
}
