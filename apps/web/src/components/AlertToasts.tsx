// Toasts for price alerts that fired (see state/alerts.ts). They dismiss themselves after a while.
import { useEffect } from 'react';
import { dismissHit, useAlerts } from '../state/alerts.ts';
import { getChart } from '../state/workspace.ts';

export function AlertToasts() {
  const hits = useAlerts((s) => s.hits);
  useEffect(() => {
    if (!hits.length) return;
    const t = setTimeout(() => dismissHit(hits[0]!.id), 15_000);
    return () => clearTimeout(t);
  }, [hits]);
  if (!hits.length) return null;
  return (
    <div className="pointer-events-none fixed bottom-12 left-1/2 z-50 flex w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2" role="status" aria-live="assertive">
      {hits.map((h) => (
        <div key={h.id} className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-lime/30 bg-ink-900/95 px-4 py-3 shadow-2xl shadow-black/60 backdrop-blur">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-lime text-ink-950" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 24 24">
              <path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0" fill="currentColor" />
            </svg>
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-semibold text-ink-100">
              {h.symbol} crossed {h.label}
            </p>
            <p className="num text-2xs text-ink-400">
              Moved {h.dir} through {getChart()?.formatPrice(h.price) ?? h.price} · {new Date(h.at).toISOString().slice(11, 19)} UTC
            </p>
          </div>
          <button type="button" onClick={() => dismissHit(h.id)} aria-label="Dismiss" className="shrink-0 rounded-md px-1.5 text-ink-400 hover:bg-ink-800 hover:text-ink-100">
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
