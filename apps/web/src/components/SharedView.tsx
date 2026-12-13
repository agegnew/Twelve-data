import type { ApiErrorBody, Bar, Snapshot, SnapshotResponse } from '@trace/contracts';
import { chartFactsText, contentHashInput, describeChart, type ChartFacts } from '@trace/engine';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { navigate } from '../ai/navigation.ts';
import { ChartController, type BarSource } from '../chart/ChartController.ts';
import { barTime, count, fmtClock, fmtDateTimeUtc, intervalLabel, providerLabel, shortId } from '../format.ts';
import { TraceLogo } from './Header.tsx';

const MAX_PAGES = 10;

// ------------------------------------------------------------------ requests authorized by the share token only
class ShareRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** GET with the share token as a Bearer credential. The visitor's own session cookie is deliberately not sent. */
async function shareGet<T>(path: string, token: string, signal: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { headers: { accept: 'application/json', authorization: `Bearer ${token}` }, credentials: 'omit', cache: 'no-store', signal });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ShareRequestError(0, 'NETWORK', 'Could not reach Trace.');
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const e = (json as ApiErrorBody | null)?.error;
    throw new ShareRequestError(res.status, e?.code ?? 'HTTP_ERROR', e?.message ?? `Request failed (${res.status}).`);
  }
  return json as T;
}

type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : null);
const str = (...vs: unknown[]): string | null => {
  for (const v of vs) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
};

/** What a resolved share points at. Only snapshot targets can be shown by this view. */
function readResolved(body: unknown): { snapshotId: string | null; kind: string | null; expiresAt: string | null } {
  const root = obj(body);
  const share = obj(root?.share) ?? root;
  const target = obj(share?.target) ?? obj(root?.target);
  const kind = str(target?.kind, share?.target, share?.targetKind);
  return {
    snapshotId: str(target?.snapshotId, share?.snapshotId, root?.snapshotId),
    kind: kind ?? (str(target?.snapshotId, share?.snapshotId, root?.snapshotId) ? 'snapshot' : null),
    expiresAt: str(share?.expiresAt, root?.expiresAt),
  };
}

function tokenFromHash(): string {
  try {
    return decodeURIComponent(location.hash.replace(/^#/, '')).trim();
  } catch {
    return '';
  }
}

type Load =
  | { phase: 'loading'; step: string }
  | { phase: 'error'; title: string; detail: string }
  | { phase: 'ready'; token: string; snapshot: Snapshot; bars: Bar[]; expiresAt: string | null };

function explain(err: unknown): { title: string; detail: string } {
  if (err instanceof ShareRequestError) {
    if (err.status === 0) return { title: 'Could not reach Trace', detail: 'Check your connection, then reload this page.' };
    if (err.status === 404 && /route not found/i.test(err.message)) {
      return { title: 'Shared links are not available on this server', detail: 'This Trace server does not serve shared snapshots.' };
    }
    if ([401, 403, 404, 410].includes(err.status) || ['AUTH_REQUIRED', 'OPERATION_FORBIDDEN', 'NOT_FOUND'].includes(err.code)) {
      return {
        title: 'This link has expired or was revoked',
        detail: 'Shared links stop working at their expiry time or when the owner revokes them. Ask the person who shared it for a new link.',
      };
    }
    if (err.status === 429) return { title: 'Too many requests', detail: 'Wait a moment, then reload this page.' };
    return { title: 'This snapshot could not be loaded', detail: err.message };
  }
  return { title: 'This snapshot could not be loaded', detail: 'Something unexpected went wrong. Reload to try again.' };
}

function useSharedSnapshot(): Load {
  const [token, setToken] = useState(tokenFromHash);
  const [state, setState] = useState<Load>({ phase: 'loading', step: 'Checking the link…' });

  useEffect(() => {
    const onHash = () => setToken(tokenFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!token) {
      setState({ phase: 'error', title: 'This link is incomplete', detail: 'The access token after “#” is missing. Copy the whole link again.' });
      return;
    }
    const ctrl = new AbortController();
    setState({ phase: 'loading', step: 'Checking the link…' });
    (async () => {
      const resolved = readResolved(await shareGet<unknown>('/api/v1/shares/resolve', token, ctrl.signal));
      if (resolved.kind !== 'snapshot' || !resolved.snapshotId) {
        setState({ phase: 'error', title: 'This link cannot be shown here', detail: 'It does not point at a snapshot, which is the only kind of share this page shows.' });
        return;
      }
      setState({ phase: 'loading', step: 'Loading the frozen bars…' });
      const base = `/api/v1/snapshots/${encodeURIComponent(resolved.snapshotId)}`;
      let page = await shareGet<SnapshotResponse>(`${base}?limit=5000`, token, ctrl.signal);
      const bars = [...page.bars];
      for (let i = 1; page.nextCursor && i < MAX_PAGES; i++) {
        page = await shareGet<SnapshotResponse>(`${base}?limit=5000&cursor=${encodeURIComponent(page.nextCursor)}`, token, ctrl.signal);
        bars.push(...page.bars);
      }
      if (page.nextCursor) throw new ShareRequestError(500, 'TOO_MANY_PAGES', 'The snapshot is larger than this view can load.');
      setState({ phase: 'ready', token, snapshot: page.snapshot, bars, expiresAt: resolved.expiresAt });
    })().catch((err: unknown) => {
      if (ctrl.signal.aborted) return;
      setState({ phase: 'error', ...explain(err) });
    });
    return () => ctrl.abort();
  }, [token]);

  return state;
}

// ------------------------------------------------------------------ engine facts
function sourceName(snapshot: Snapshot): string {
  return snapshot.series.provider === 'synthetic_fixture' ? 'Synthetic, not market data' : providerLabel(snapshot.series.provider);
}

const isChartFacts = (v: unknown): v is ChartFacts => {
  const o = obj(v);
  return !!o && typeof o.barCount === 'number' && Array.isArray(o.ledger) && obj(o.sma) !== null && Array.isArray(o.events);
};

type Facts = { phase: 'loading' } | { phase: 'ready'; lines: string[]; origin: 'server' | 'browser' };

/** The server's describe summary for the snapshot; when it is unavailable, the same engine runs here on the same bars. */
function useFacts(load: Load): Facts {
  const [facts, setFacts] = useState<Facts>({ phase: 'loading' });
  const ready = load.phase === 'ready' ? load : null;

  useEffect(() => {
    if (!ready) return;
    const { snapshot, bars, token } = ready;
    const identity = { symbol: snapshot.series.symbol, interval: snapshot.series.interval, source: sourceName(snapshot) };
    const ctrl = new AbortController();
    setFacts({ phase: 'loading' });
    shareGet<unknown>(`/api/v1/snapshots/${encodeURIComponent(snapshot.id)}/describe`, token, ctrl.signal)
      .then((body) => {
        const o = obj(body);
        const text = str(o?.text, o?.summary, o?.description);
        const ledger = [o?.facts, o?.chartFacts, o].find(isChartFacts);
        const rendered = text ?? (ledger ? chartFactsText(ledger, identity) : null);
        if (!rendered) throw new Error('describe returned no summary');
        setFacts({ phase: 'ready', lines: rendered.split('\n'), origin: 'server' });
      })
      .catch(() => {
        if (ctrl.signal.aborted) return;
        const local = describeChart({ bars, unit: snapshot.series.currency, smaPeriod: 20, rsiPeriod: 14, policy: snapshot.policy, maxEvents: 3 });
        setFacts({ phase: 'ready', lines: chartFactsText(local, identity).split('\n'), origin: 'browser' });
      });
    return () => ctrl.abort();
  }, [ready]);

  return facts;
}

// ------------------------------------------------------------------ integrity
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

type Integrity =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'match'; hash: string }
  | { phase: 'mismatch'; expected: string; computed: string }
  | { phase: 'unsupported' };

function IntegrityCheck({ snapshot, bars }: { snapshot: Snapshot; bars: Bar[] }) {
  const [state, setState] = useState<Integrity>({ phase: 'idle' });

  const verify = async () => {
    if (!globalThis.crypto?.subtle) return setState({ phase: 'unsupported' });
    setState({ phase: 'checking' });
    // Same canonical envelope the server hashed at capture: all metadata except contentHash, plus every frozen bar.
    const computed = await sha256Hex(contentHashInput(snapshot, bars));
    setState(computed === snapshot.contentHash ? { phase: 'match', hash: computed } : { phase: 'mismatch', expected: snapshot.contentHash, computed });
  };

  return (
    <section aria-labelledby="integrity-title" className="space-y-2">
      <h2 id="integrity-title" className="font-medium text-ink-100">
        Integrity
      </h2>
      <p className="text-ink-400">Recompute the SHA-256 of the canonical snapshot in this browser and compare it with the hash recorded at capture.</p>
      <button
        type="button"
        onClick={() => void verify()}
        disabled={state.phase === 'checking'}
        className="rounded-md border border-ink-600 px-3 py-1.5 text-ink-100 hover:bg-ink-800 disabled:opacity-50"
      >
        {state.phase === 'checking' ? 'Verifying…' : 'Verify integrity'}
      </button>
      <div aria-live="polite" className="num">
        {state.phase === 'match' && (
          <p className="text-rise" title={state.hash}>
            sha256 matches ✓ {state.hash.slice(0, 8)}…
            <span className="ml-1 text-ink-400">over {count(bars.length, 'bar')}</span>
          </p>
        )}
        {state.phase === 'mismatch' && (
          <div className="space-y-1 rounded-md border border-fall/50 bg-fall/10 px-3 py-2 text-fall">
            <p className="font-medium">sha256 mismatch: these bars are not the ones that were captured.</p>
            <p className="break-all text-2xs">Recorded {state.expected}</p>
            <p className="break-all text-2xs">Computed {state.computed}</p>
          </div>
        )}
        {state.phase === 'unsupported' && <p className="text-warn">This browser only offers SHA-256 on secure (HTTPS) pages, so it cannot verify here.</p>}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ page
function FrozenChart({ snapshot, bars }: { snapshot: Snapshot; bars: Bar[] }) {
  const el = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!el.current) return;
    const chart = new ChartController(el.current);
    const index = new Map(bars.map((b, i) => [b.id, i]));
    const source: BarSource = { bars, indexOf: (id) => index.get(id) };
    chart.setSeriesInfo(snapshot.series);
    chart.setSource(source);
    return () => chart.dispose();
  }, [bars]);

  return (
    <div className="relative min-h-[360px] min-w-0 bg-ink-900 max-lg:h-[58dvh]">
      <div ref={el} className="absolute inset-0 isolate" role="img" aria-label={`Price chart of the frozen snapshot: ${snapshot.series.symbol}, ${count(bars.length, 'bar')}`} />
      <div className="pointer-events-none absolute left-3 top-3 z-10 rounded-md border border-mark/40 bg-ink-950/85 px-3 py-1.5 text-mark">
        Snapshot <span className="num">· captured {fmtClock(snapshot.capturedAt)} UTC</span>
      </div>
    </div>
  );
}

function Row({ term, children, title }: { term: string; children: ReactNode; title?: string }) {
  return (
    <div className="flex gap-3 py-1">
      <dt className="w-28 shrink-0 text-ink-400">{term}</dt>
      <dd className="num min-w-0 break-words text-ink-100" title={title}>
        {children}
      </dd>
    </div>
  );
}

function Details({ load }: { load: Extract<Load, { phase: 'ready' }> }) {
  const { snapshot, bars, expiresAt } = load;
  const facts = useFacts(load);
  const s = snapshot.series;
  const synthetic = s.provider === 'synthetic_fixture';

  return (
    <aside aria-label="Snapshot details" className="min-h-0 space-y-6 overflow-y-auto border-ink-700 bg-ink-900 px-5 py-4 max-lg:border-t lg:border-l">
      <section aria-labelledby="identity-title">
        <h2 id="identity-title" className="mb-1 font-medium text-ink-100">
          What was captured
        </h2>
        <dl>
          <Row term="Instrument">{s.symbol}</Row>
          <Row term="Interval">
            {intervalLabel(s.interval)} <span className="text-ink-400">({s.interval})</span>
          </Row>
          <Row term="Source">{synthetic ? <span className="text-warn">Synthetic, not market data</span> : providerLabel(s.provider)}</Row>
          <Row term="Bars">
            {count(bars.length, 'bar')}
            {bars.length > 0 && (
              <span className="text-ink-400">
                {' '}
                · {barTime(bars[0], true)} to {barTime(bars[bars.length - 1], true)}
              </span>
            )}
          </Row>
          <Row term="Captured">{fmtDateTimeUtc(snapshot.capturedAt) ?? snapshot.capturedAt}</Row>
          <Row term="Data revision" title={snapshot.dataRevision}>
            {shortId(snapshot.dataRevision, 12, 6)}
          </Row>
          <Row term="Engine">{snapshot.engineVersion}</Row>
          <Row term="Bar policy">{snapshot.policy.barPolicy.replaceAll('_', ' ')}</Row>
          <Row term="Content hash" title={snapshot.contentHash}>
            {shortId(snapshot.contentHash, 10, 6)}
          </Row>
          {expiresAt && <Row term="Link expires">{fmtDateTimeUtc(expiresAt) ?? expiresAt}</Row>}
        </dl>
      </section>

      <IntegrityCheck snapshot={snapshot} bars={bars} />

      <section aria-labelledby="facts-title" className="space-y-2">
        <h2 id="facts-title" className="font-medium text-ink-100">
          Engine facts
        </h2>
        {facts.phase === 'loading' ? (
          <p className="text-ink-400">Reading the facts…</p>
        ) : (
          <>
            <div className="num space-y-1 text-ink-300">
              {facts.lines.map((line, i) => (
                <p key={i}>{line}</p>
              ))}
            </div>
            <p className="text-2xs text-ink-400">
              {facts.origin === 'server'
                ? 'Computed by the Trace engine from these frozen bars.'
                : 'The server summary was unavailable, so the same Trace engine computed these facts in this browser from the frozen bars.'}
            </p>
          </>
        )}
      </section>
    </aside>
  );
}

/** Read-only page for /s#<token>: one frozen snapshot, its identity, engine facts and an in-browser hash check. */
export function SharedView() {
  const load = useSharedSnapshot();

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-ink-700 bg-ink-900 px-5 py-3">
        <TraceLogo />
        <span className="rounded-md border border-mark/40 bg-mark/10 px-2.5 py-1 text-mark">Shared snapshot · read-only</span>
        {load.phase === 'ready' && (
          <span className="num text-ink-300 max-sm:hidden">
            {load.snapshot.series.symbol} · {intervalLabel(load.snapshot.series.interval)} · {sourceName(load.snapshot)}
          </span>
        )}
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate('/');
          }}
          className="ml-auto rounded-md border border-ink-600 px-3 py-1.5 text-ink-100 hover:bg-ink-800"
        >
          Open Trace
        </a>
      </header>

      {load.phase === 'loading' && (
        <p className="grid flex-1 place-items-center text-ink-400" role="status">
          {load.step}
        </p>
      )}

      {load.phase === 'error' && (
        <div className="grid flex-1 place-items-center px-5">
          <div role="alert" className="max-w-md space-y-2 rounded-lg border border-fall/40 bg-fall/10 px-5 py-4">
            <h1 className="text-[15px] font-semibold text-ink-100">{load.title}</h1>
            <p className="text-ink-300">{load.detail}</p>
          </div>
        </div>
      )}

      {load.phase === 'ready' && (
        <main className="grid min-h-0 flex-1 grid-cols-1 max-lg:overflow-y-auto lg:grid-cols-[minmax(0,1fr)_380px]">
          <h1 className="sr-only">
            Shared snapshot of {load.snapshot.series.symbol}, captured {fmtDateTimeUtc(load.snapshot.capturedAt)}
          </h1>
          <FrozenChart snapshot={load.snapshot} bars={load.bars} />
          <Details load={load} />
        </main>
      )}
    </div>
  );
}
