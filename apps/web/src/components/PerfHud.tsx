import { useEffect, useRef, useState } from 'react';
import type { ChartController, PerfStats } from '../chart/ChartController.ts';
import { type ExchangeLatency, exchangeLatency, syncClock } from '../chart/exchangeLatency.ts';
import { toggleHud, useIndicators } from '../chart/indicatorStore.ts';
import { shortcutBlocked } from '../chart/keys.ts';
import { firstNormalSeriesKey, isStressSeries, stressSeriesKey } from '../chart/stress.ts';
import { selectSeries, useWorkspace } from '../state/workspace.ts';

const ms = (v: number | null, digits = 1) => (v === null ? '–' : `${v.toFixed(digits)} ms`);
const pair = (a: number | null, b: number | null) => (a === null || b === null ? '–' : `${a.toFixed(0)} / ${b.toFixed(0)} ms`);

/** Opens and closes the speed HUD from the P key and from `window.dispatchEvent(new Event('trace:toggle-hud'))`. */
export function useHudShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== 'p' && e.key !== 'P') || shortcutBlocked(e)) return;
      e.preventDefault();
      toggleHud();
    };
    const onToggle = () => toggleHud();
    window.addEventListener('keydown', onKey);
    window.addEventListener('trace:toggle-hud', onToggle);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('trace:toggle-hud', onToggle);
    };
  }, []);
}

/**
 * Measured, not claimed: frame rate, update rate, receive-to-paint latency, coalescing and the highs/lows check,
 * all read from this browser while it runs. Polled twice a second; nothing here runs per tick.
 */
export function PerfHud({ controller }: { controller: ChartController | null }) {
  const open = useIndicators((s) => s.hudOpen);
  const [stats, setStats] = useState<PerfStats | null>(null);
  const [ex, setEx] = useState<ExchangeLatency | null>(null);

  useEffect(() => {
    if (!open || !controller) return;
    void syncClock();
    const read = () => {
      setStats(controller.perfStats());
      setEx(exchangeLatency());
    };
    read();
    const id = window.setInterval(read, 500);
    return () => window.clearInterval(id);
  }, [open, controller]);

  if (!open) return null;
  const s = stats;
  const kept = s && s.extremesChecked > 0 ? ((s.extremesChecked - s.extremesMismatched) / s.extremesChecked) * 100 : null;

  return (
    <section aria-label="Speed measurements" className="num pointer-events-auto w-60 rounded-lg border border-ink-700 bg-ink-950/90 px-3 py-2.5 text-2xs text-ink-300 shadow-xl shadow-black/30">
      <div className="mb-1.5 flex items-center justify-between">
        <h2 className="text-xs font-medium text-ink-100">Speed, measured here</h2>
        <button type="button" className="h-6 rounded px-1.5 text-ink-400 hover:bg-ink-800 hover:text-ink-100" onClick={() => toggleHud(false)} aria-keyshortcuts="P">
          Hide
        </button>
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5">
        {ex && ex.samples > 0 ? (
          <>
            <Row label="Exchange → screen p50" value={ms(ex.p50, 0)} good={ex.p50 !== null && ex.p50 < 500} />
            <Row label="Exchange → screen p95" value={ms(ex.p95, 0)} />
            <Row label="↳ exchange → server, p50/p95" value={pair(ex.serverP50, ex.serverP95)} />
            <Row label="↳ server → painted, p50/p95" value={pair(ex.browserP50, ex.browserP95)} good={ex.browserP50 !== null && ex.browserP50 < 50} />
            <Row label="Clock sync" value={ex.uncertainty === null ? '–' : `±${ex.uncertainty.toFixed(0)} ms`} />
          </>
        ) : (
          <Row label="Exchange → screen" value={ex?.streaming ? 'measuring…' : 'needs live crypto trades'} />
        )}
        <Row label="Frames per second" value={s ? String(s.fps) : '–'} />
        <Row label="Updates received" value={s ? `${s.ticksPerSec}/s` : '–'} />
        <Row label="Receive → paint p50" value={ms(s?.latencyP50Ms ?? null)} good={s?.latencyP50Ms != null && s.latencyP50Ms < 16.7} />
        <Row label="Receive → paint p95" value={ms(s?.latencyP95Ms ?? null)} good={s?.latencyP95Ms != null && s.latencyP95Ms < 16.7} />
        <Row label="Chart paints" value={s ? `${s.paintsPerSec}/s` : '–'} />
        <Row label="Updates per paint" value={s?.ticksPerPaint != null ? s.ticksPerPaint.toFixed(1) : '–'} />
        <Row label="Main-thread apply p95" value={ms(s?.p95PaintMs ?? null, 2)} />
        <Row label="Bars in memory" value={s ? s.bars.toLocaleString('en-US') : '–'} />
        <Row label="First candle after load" value={ms(s?.timeToFirstCandleMs ?? null, 0)} />
        <Row
          label="Highs/lows kept"
          value={kept === null ? 'waiting for live updates' : `${kept === 100 ? '100' : kept.toFixed(1)}% of ${s!.extremesChecked.toLocaleString('en-US')}`}
          good={kept === 100}
          bad={kept !== null && kept < 100}
        />
        <Row label="Slowest indicator step (worker)" value={ms(s?.indicatorMs ?? null)} />
      </dl>
      <StressControl />
    </section>
  );
}

function Row({ label, value, good, bad }: { label: string; value: string; good?: boolean; bad?: boolean }) {
  return (
    <>
      <dt className="text-ink-400">{label}</dt>
      <dd className={`text-right ${bad ? 'text-fall' : good ? 'text-rise' : 'text-ink-100'}`}>{value}</dd>
    </>
  );
}

/** Switches to the synthetic stress series and back. Hidden when the server offers no such series. */
function StressControl() {
  const instruments = useWorkspace((s) => s.instruments);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const previous = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stressKey = stressSeriesKey(instruments);
  if (!stressKey) return null;
  const active = isStressSeries(seriesKey, instruments);

  const run = async () => {
    setBusy(true);
    try {
      if (active) {
        const back = previous.current ?? firstNormalSeriesKey(instruments);
        previous.current = null;
        if (back) await selectSeries(back);
      } else {
        previous.current = seriesKey;
        await selectSeries(stressKey);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 flex items-center justify-between gap-2 border-t border-ink-700 pt-2">
      <span className="text-ink-400">{active ? 'Synthetic stress feed running' : 'Synthetic high-rate test feed'}</span>
      <button
        type="button"
        className="h-7 shrink-0 rounded-md border border-ink-600 px-2.5 text-ink-100 hover:bg-ink-800 disabled:opacity-50"
        onClick={() => void run()}
        disabled={busy}
      >
        {active ? 'Stop stress test' : 'Stress ×100'}
      </button>
    </div>
  );
}
