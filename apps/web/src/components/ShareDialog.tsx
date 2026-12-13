import type { Snapshot } from '@trace/contracts';
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { apiRequest, ApiFailure } from '../api.ts';
import { count, fmtClock, fmtDateTimeUtc, intervalLabel, providerLabel, shortId } from '../format.ts';
import { useWorkspace } from '../state/workspace.ts';
import { DIALOG_CLASS, openOverlay, useModalDialog } from './hotkeys.ts';

const EXPIRY_OPTIONS = [
  { label: '1 hour', seconds: 3_600 },
  { label: '24 hours', seconds: 86_400 },
  { label: '7 days', seconds: 604_800 },
] as const;

// ------------------------------------------------------------------ is sharing implemented on this server?
type Support = 'unknown' | 'supported' | 'unsupported';
// Sharing ships with this build, so there is nothing to probe (a probe would log a 401 on every page load).
let support: Support = 'supported';
let probing = false;
const supportListeners = new Set<() => void>();

function setSupport(next: Support) {
  support = next;
  for (const fn of supportListeners) fn();
}

/**
 * Asks the resolve route without a token. An implemented route refuses the request (401/403/400, or a 404 about the
 * share); only the router's own "Route not found" means sharing does not exist here, and then Share stays hidden.
 */
async function probeSupport() {
  if (probing || support !== 'unknown') return;
  probing = true;
  try {
    const res = await fetch('/api/v1/shares/resolve', { headers: { accept: 'application/json' }, credentials: 'omit' });
    if (res.status >= 500) return;
    let message = '';
    try {
      message = ((await res.json()) as { error?: { message?: string } }).error?.message ?? '';
    } catch {
      // Non-JSON answer: decide on the status alone.
    }
    setSupport(res.status === 404 && /route not found/i.test(message) ? 'unsupported' : 'supported');
  } catch {
    // Offline: leave Share hidden; the next mount probes again.
  } finally {
    probing = false;
  }
}

function useShareSupport(): Support {
  const value = useSyncExternalStore(
    (fn) => {
      supportListeners.add(fn);
      return () => supportListeners.delete(fn);
    },
    () => support,
    () => 'unknown' as Support,
  );
  return value;
}

/** The frozen data a link can point at: the pinned snapshot, else the snapshot behind the current verified result. */
export function useShareTarget(): Snapshot | null {
  const pinned = useWorkspace((s) => s.pinned);
  const result = useWorkspace((s) => s.result);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  if (pinned) return pinned.snapshot;
  return result?.snapshot && result.seriesKey === seriesKey ? result.snapshot : null;
}

export function ShareButton({ className }: { className: string }) {
  const target = useShareTarget();
  const supported = useShareSupport();
  if (!target || supported !== 'supported') return null;
  return (
    <button type="button" className={className} aria-haspopup="dialog" onClick={() => openOverlay('share')} title="Create a read-only link to this frozen snapshot">
      Share
    </button>
  );
}

// ------------------------------------------------------------------ creating a link
type Loose = Record<string, unknown>;
const str = (...vs: unknown[]): string | null => {
  for (const v of vs) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
};

/** Builds the link on this origin from the token (or the token inside shareUrl's fragment). */
function readShareLink(body: unknown): { link: string; expiresAt: string | null } | null {
  const o = (body && typeof body === 'object' ? body : {}) as Loose;
  const url = str(o.shareUrl, o.url);
  const hash = url?.indexOf('#') ?? -1;
  const token = str(o.token, o.shareToken) ?? (url && hash >= 0 ? url.slice(hash + 1) : null);
  const link = token ? `${location.origin}/s#${token}` : url;
  return link ? { link, expiresAt: str(o.expiresAt) } : null;
}

/** POST /api/v1/investigations/{id}/shares for one snapshot (the share service also accepts the docs' nested target). */
function createShare(investigationId: string, snapshotId: string, expiresInSeconds: number): Promise<unknown> {
  return apiRequest<unknown>('POST', `/api/v1/investigations/${encodeURIComponent(investigationId)}/shares`, {
    target: 'snapshot',
    snapshotId,
    expiresInSeconds,
  });
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'creating' }
  | { kind: 'ready'; link: string; expiresAt: string | null; copied: boolean; note: string | null }
  | { kind: 'error'; message: string };

export function ShareDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useModalDialog(ref, onClose);
  const liveTarget = useShareTarget();
  // Freeze what is being shared when the dialog opens, so a new result cannot swap it mid-way.
  const [snapshot] = useState(liveTarget);
  const [expiry, setExpiry] = useState<number>(EXPIRY_OPTIONS[1].seconds);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const linkRef = useRef<HTMLInputElement>(null);
  const expiryId = useId();

  const create = async () => {
    const inv = useWorkspace.getState().investigation;
    if (!snapshot || !inv) return;
    setPhase({ kind: 'creating' });
    try {
      const link = readShareLink(await createShare(inv.id, snapshot.id, expiry));
      setPhase(link ? { kind: 'ready', ...link, copied: false, note: null } : { kind: 'error', message: 'The server answered without a link.' });
    } catch (err) {
      if (err instanceof ApiFailure && (err.status === 404 || err.code === 'FEATURE_NOT_ENABLED')) {
        setSupport('unsupported');
        setPhase({ kind: 'error', message: 'Sharing is not enabled on this server.' });
      } else {
        setPhase({ kind: 'error', message: err instanceof ApiFailure && err.status ? `Could not create a link: ${err.message}` : 'Could not reach the Trace server.' });
      }
    }
  };

  const copy = async (link: string, expiresAt: string | null) => {
    try {
      await navigator.clipboard.writeText(link);
      setPhase({ kind: 'ready', link, expiresAt, copied: true, note: 'Link copied to the clipboard.' });
    } catch {
      linkRef.current?.select();
      setPhase({ kind: 'ready', link, expiresAt, copied: false, note: 'Copying was blocked. The link is selected; copy it with the keyboard.' });
    }
  };

  const series = snapshot?.series;
  return (
    <dialog ref={ref} aria-labelledby="share-title" className={DIALOG_CLASS}>
      <div className="flex max-h-[calc(100dvh-32px)] flex-col">
        <div className="flex items-center justify-between border-b border-ink-700 px-5 py-3.5">
          <h2 id="share-title" className="text-[15px] font-semibold">
            Share a read-only link
          </h2>
          <button type="button" onClick={onClose} className="rounded-md px-2.5 py-1 text-ink-300 hover:bg-ink-800 hover:text-ink-100">
            Close
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          <p className="text-ink-300">
            Anyone with the link can open this frozen snapshot: its bars, identity and engine facts. They cannot change your investigation, and new
            prices never alter what they see.
          </p>

          {snapshot && series ? (
            <div className="rounded-lg border border-mark/30 bg-ink-850 px-3.5 py-3">
              <p className="text-mark">
                Snapshot <span className="num">· captured {fmtClock(snapshot.capturedAt)} UTC</span>
              </p>
              <p className="num mt-1 text-ink-300">
                {series.symbol} · {intervalLabel(series.interval)} · {series.provider === 'synthetic_fixture' ? 'Synthetic, not market data' : providerLabel(series.provider)} ·{' '}
                {count(snapshot.barCount, 'bar')}
              </p>
              <p className="num mt-1 text-2xs text-ink-400" title={snapshot.contentHash}>
                sha256 {shortId(snapshot.contentHash, 10, 6)}
              </p>
            </div>
          ) : (
            <p className="text-ink-400">Pin the view or run a rule first; only frozen snapshots can be shared.</p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor={expiryId} className="text-ink-300">
              Link expires after
            </label>
            <select
              id={expiryId}
              data-autofocus
              value={expiry}
              onChange={(e) => {
                setExpiry(Number(e.target.value));
                // A different lifetime needs a new link; the old one keeps its own expiry.
                if (phase.kind !== 'creating') setPhase({ kind: 'idle' });
              }}
              className="rounded-md border border-ink-700 bg-ink-800 px-2.5 py-1.5 text-ink-100 hover:border-ink-600"
            >
              {EXPIRY_OPTIONS.map((o) => (
                <option key={o.seconds} value={o.seconds}>
                  {o.label}
                </option>
              ))}
            </select>
            {phase.kind !== 'ready' && (
              <button
                type="button"
                onClick={() => void create()}
                disabled={!snapshot || phase.kind === 'creating'}
                className="rounded-md bg-mark px-3.5 py-1.5 font-medium text-ink-950 hover:bg-[#d6f98f] disabled:opacity-50"
              >
                {phase.kind === 'creating' ? 'Creating…' : 'Create link'}
              </button>
            )}
          </div>

          {phase.kind === 'ready' && (
            <div className="space-y-2">
              <div className="flex gap-2">
                <label htmlFor="share-link" className="sr-only">
                  Share link
                </label>
                <input
                  id="share-link"
                  ref={linkRef}
                  readOnly
                  value={phase.link}
                  onFocus={(e) => e.currentTarget.select()}
                  className="num min-w-0 flex-1 rounded-md border border-ink-700 bg-ink-950 px-2.5 py-1.5 text-ink-100"
                />
                <button
                  type="button"
                  onClick={() => void copy(phase.link, phase.expiresAt)}
                  className="shrink-0 rounded-md bg-mark px-3.5 py-1.5 font-medium text-ink-950 hover:bg-[#d6f98f]"
                >
                  {phase.copied ? 'Copied' : 'Copy link'}
                </button>
              </div>
              <p className="text-2xs text-ink-400">
                {fmtDateTimeUtc(phase.expiresAt) ? `Expires ${fmtDateTimeUtc(phase.expiresAt)}.` : 'Expires after the chosen time.'} The access token is the part
                after #, which browsers never send to a server or put in a referrer.
              </p>
            </div>
          )}

          <p role="status" className={phase.kind === 'error' ? 'text-fall' : 'text-ink-300'}>
            {phase.kind === 'error' ? phase.message : phase.kind === 'ready' ? phase.note : null}
          </p>
        </div>
      </div>
    </dialog>
  );
}
