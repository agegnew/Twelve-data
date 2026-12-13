import { useEffect, useRef, useState } from 'react';
import { DrawOverlay } from '../draw/DrawTools.tsx';
import { renderUserDrawings } from '../draw/userDraw.ts';
import { ChartController, type FocusInfo } from '../chart/ChartController.ts';
import { useIndicators } from '../chart/indicatorStore.ts';
import { isStressSeries } from '../chart/stress.ts';
import { useShownIdentity } from '../chart/useShownIdentity.ts';
import { activeSource, activeStore, attachChart, returnToLatest, useWorkspace } from '../state/workspace.ts';
import { emptyChartMessage } from './chartMessages.ts';
import { ChartToolbar } from './ChartToolbar.tsx';
import { CrosshairLegend } from './CrosshairLegend.tsx';
import { PerfHud, useHudShortcuts } from './PerfHud.tsx';

export function ChartStage() {
  const el = useRef<HTMLDivElement>(null);
  const [controller, setController] = useState<ChartController | null>(null);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const identity = useShownIdentity();
  useHudShortcuts();

  useEffect(() => {
    if (!el.current) return;
    const c = new ChartController(el.current);
    attachChart(c);
    c.setIndicators(useIndicators.getState().items);
    // Indicator edits go straight to the chart; React never re-renders the canvas.
    const unsub = useIndicators.subscribe((s, prev) => {
      if (s.items !== prev.items) c.setIndicators(s.items);
    });
    setController(c);
    renderUserDrawings();
    return () => {
      unsub();
      setController(null);
      attachChart(null);
      c.dispose();
    };
  }, []);

  // Crypto never closes: the chart shows a missing interval there as a gap instead of closing it up.
  useEffect(() => controller?.setSeriesInfo(identity), [controller, identity]);

  const name = identity ? `${identity.symbol} ${identity.interval}` : (seriesKey ?? 'market');

  return (
    <section aria-label="Chart" className="relative flex min-h-[320px] min-w-0 flex-1 flex-col max-sm:min-h-[400px]">
      <ChartToolbar controller={controller} />
      <div className="relative min-h-0 flex-1">
        <div
          ref={el}
          tabIndex={0}
          role="application"
          aria-roledescription="interactive price chart"
          aria-label={`Price chart, ${name}`}
          aria-describedby="chart-keys"
          aria-keyshortcuts="ArrowLeft ArrowRight + - Home F Escape"
          className="absolute inset-0 isolate focus-visible:-outline-offset-2"
          onKeyDown={(e) => {
            if (controller?.handleKey(e.nativeEvent)) e.preventDefault();
          }}
        />
        <p id="chart-keys" className="sr-only">
          Left and right arrows pan, shift moves further. Plus and minus zoom. Home returns to the latest bar. F fits all loaded bars. Escape clears an evidence
          focus. I opens indicators and P shows speed measurements from anywhere on the page.
        </p>
        <DrawOverlay controller={controller} />
        <CrosshairLegend controller={controller} />
        <div className="pointer-events-none absolute right-16 top-2 z-20 flex max-w-[calc(100%-5rem)] flex-col items-end gap-2">
          <FocusPill controller={controller} />
          <PerfHud controller={controller} />
        </div>
        <StageStatus controller={controller} />
      </div>
    </section>
  );
}

const PILL_TONE: Record<FocusInfo['status'], string> = {
  match: 'border-rise/40',
  no_match: 'border-ink-600',
  insufficient_data: 'border-warn/50',
  unavailable: 'border-warn/50',
};
const DOT_TONE: Record<FocusInfo['status'], string> = { match: 'bg-rise', no_match: 'bg-ink-400', insufficient_data: 'bg-warn', unavailable: 'bg-warn' };

/** Status of the evidence drawn on the chart, with a way to clear it. Changes only when the focus changes. */
function FocusPill({ controller }: { controller: ChartController | null }) {
  const [info, setInfo] = useState<FocusInfo | null>(null);
  useEffect(() => controller?.onFocusChange(setInfo), [controller]);
  return (
    <>
      <div role="status" aria-live="polite" className="sr-only">
        {info?.text ?? ''}
      </div>
      {info && (
        <div className={`pointer-events-auto flex items-center gap-2 rounded-full border bg-ink-950/90 py-0.5 pl-3 pr-0.5 text-ink-100 shadow-lg shadow-black/30 ${PILL_TONE[info.status]}`}>
          <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_TONE[info.status]}`} />
          <span className="num text-[13px]">{info.text}</span>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-full text-ink-400 hover:bg-ink-800 hover:text-ink-100"
            aria-label="Clear the evidence drawn on the chart"
            onClick={() => controller?.clearFocus()}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M2 2 L8 8 M8 2 L2 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
    </>
  );
}

/** Loading, snapshot and follow-latest overlays, plus the synthetic watermark. Re-renders on the throttled market signal only. */
function StageStatus({ controller }: { controller: ChartController | null }) {
  const atLatest = useWorkspace((s) => s.atLatest);
  const pinned = useWorkspace((s) => s.pinned);
  const loadingOlder = useWorkspace((s) => s.loadingOlder);
  const boot = useWorkspace((s) => s.boot);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const instruments = useWorkspace((s) => s.instruments);
  const streamState = useWorkspace((s) => s.streamState);
  useWorkspace((s) => s.marketVersion);
  useWorkspace((s) => s.statusVersion);
  const empty = (activeSource()?.bars.length ?? 0) === 0;
  const provider = useShownIdentity()?.provider ?? null;
  const watermark = isStressSeries(seriesKey, instruments) ? 'Synthetic · stress test' : provider === 'synthetic_fixture' ? 'Synthetic data' : null;
  // An empty live chart says why when the feed is degraded, instead of "Loading" forever.
  const message = empty || boot === 'starting' ? emptyChartMessage(boot, streamState, pinned ? null : (activeStore()?.status ?? null)) : null;

  useEffect(() => {
    controller?.setWatermark(watermark);
  }, [controller, watermark]);

  return (
    <>
      {(empty || boot === 'starting') && (
        <div className="absolute inset-0 grid place-items-center px-6 text-center text-ink-400">
          {message && (
            <div role="status" className="max-w-md space-y-1">
              <p className={message.detail ? 'text-ink-100' : undefined}>{message.title}</p>
              {message.detail && <p>{message.detail}</p>}
            </div>
          )}
        </div>
      )}
      {loadingOlder && (
        <div role="status" className="absolute bottom-9 left-3 rounded-md bg-ink-800/90 px-2.5 py-1 text-ink-300">
          Loading earlier bars…
        </div>
      )}
      {pinned && (
        <div className="pointer-events-none absolute bottom-9 left-3 max-w-[min(70%,32rem)] rounded-md border border-mark/30 bg-ink-950/85 px-3 py-1.5 text-ink-300">
          Showing a frozen snapshot of {pinned.bars.length.toLocaleString('en-US')} bars. Live prices keep arriving in the background and cannot change it.
        </div>
      )}
      {!atLatest && !pinned && (
        <button
          type="button"
          className="absolute bottom-9 right-20 rounded-md border border-ink-600 bg-ink-800 px-3 py-1.5 text-ink-100 shadow-lg hover:bg-ink-700"
          onClick={returnToLatest}
          aria-keyshortcuts="Home"
        >
          Return to latest
        </button>
      )}
    </>
  );
}
