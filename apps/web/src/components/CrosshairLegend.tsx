import { useEffect, useRef } from 'react';
import type { ChartController, LegendState } from '../chart/ChartController.ts';
import { displayDecimal } from '../chart/legend.ts';
import { useShownIdentity } from '../chart/useShownIdentity.ts';
import { useWorkspace } from '../state/workspace.ts';

const DIR_CLASS: Record<LegendState['direction'], string> = { up: 'text-rise', down: 'text-fall', flat: 'text-ink-100' };

function decimalsOf(v: string): number {
  return v.split('.')[1]?.length ?? 0;
}

/**
 * Top-left legend: exact O/H/L/C of the hovered bar (or the latest), its change against the previous close, and the
 * value of every drawn indicator at that bar. Written straight into the DOM from the chart's legend events, so live
 * prices and pointer moves never re-render React.
 */
export function CrosshairLegend({ controller }: { controller: ChartController | null }) {
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const pinned = useWorkspace((s) => s.pinned);
  const identity = useShownIdentity();
  const refs = {
    time: useRef<HTMLSpanElement>(null),
    ohlc: useRef<HTMLSpanElement>(null),
    o: useRef<HTMLSpanElement>(null),
    h: useRef<HTMLSpanElement>(null),
    l: useRef<HTMLSpanElement>(null),
    c: useRef<HTMLSpanElement>(null),
    chg: useRef<HTMLSpanElement>(null),
    note: useRef<HTMLSpanElement>(null),
    ind: useRef<HTMLDivElement>(null),
    root: useRef<HTMLDivElement>(null),
  };

  useEffect(() => {
    if (!controller) return;
    let signature = '';
    let valueEls: HTMLSpanElement[][] = [];
    return controller.onLegend((s) => {
      const root = refs.root.current;
      if (!root) return;
      root.hidden = s === null;
      if (!s) return;
      root.dataset.hovered = String(s.hovered);
      refs.time.current!.textContent = s.time;
      refs.ohlc.current!.className = DIR_CLASS[s.direction];
      refs.o.current!.textContent = s.open;
      refs.h.current!.textContent = s.high;
      refs.l.current!.textContent = s.low;
      refs.c.current!.textContent = s.close;
      const chg = refs.chg.current!;
      chg.textContent = s.change === null ? '' : `${s.change}${s.changePct ? ` (${s.changePct})` : ''}`;
      chg.className = s.change === null ? '' : s.change.startsWith('+') ? 'text-rise' : s.change.startsWith('-') ? 'text-fall' : 'text-ink-300';
      refs.note.current!.textContent = s.provisional ? 'provisional' : '';

      // Indicator rows: rebuilt only when the set changes, otherwise only their text is updated.
      const host = refs.ind.current!;
      const sig = s.indicators.map((i) => `${i.label}|${i.color}|${i.values.length}`).join(';');
      if (sig !== signature) {
        signature = sig;
        host.replaceChildren();
        valueEls = s.indicators.map((ind) => {
          const row = document.createElement('span');
          row.className = 'inline-flex items-baseline gap-1.5';
          const swatch = document.createElement('span');
          swatch.className = 'inline-block h-0.5 w-3 self-center rounded-full';
          swatch.style.background = ind.color;
          const name = document.createElement('span');
          name.className = 'text-ink-400';
          name.textContent = ind.label;
          row.append(swatch, name);
          const els = ind.values.map(() => {
            const v = document.createElement('span');
            v.className = 'text-ink-100';
            row.append(v);
            return v;
          });
          host.append(row);
          return els;
        });
      }
      const priceDecimals = decimalsOf(s.close);
      s.indicators.forEach((ind, k) => {
        const isRsi = ind.label.startsWith('RSI');
        const isVolume = ind.label === 'Volume';
        ind.values.forEach((v, j) => {
          const el = valueEls[k]?.[j];
          if (!el) return;
          // undefined: the worker has not finished this bar yet; null: no value (warm-up or missing input).
          el.textContent =
            v.value === undefined ? '…'
            : v.value === null ? (isVolume ? 'not reported' : 'n/a')
            : displayDecimal(v.value, isRsi ? 2 : isVolume ? 0 : priceDecimals + 2);
        });
      });
    });
    // The refs are stable; only a new controller needs a new subscription.
  }, [controller]);

  return (
    <div
      ref={refs.root}
      aria-hidden="true"
      className="group num pointer-events-none absolute left-3 top-2 z-10 max-w-[calc(100%-5.5rem)] select-none text-2xs text-ink-300 [text-shadow:0_0_6px_#111d30,0_0_2px_#111d30]"
    >
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-[13px] font-medium text-ink-100">{identity?.symbol ?? seriesKey ?? ''}</span>
        <span className="text-ink-400">{identity?.interval ?? ''}</span>
        {pinned && <span className="text-mark">snapshot</span>}
        <span ref={refs.time} className="text-ink-400" />
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span ref={refs.ohlc} className="text-ink-100">
          <span className="text-ink-400">O</span> <span ref={refs.o} /> <span className="text-ink-400">H</span> <span ref={refs.h} />{' '}
          <span className="text-ink-400">L</span> <span ref={refs.l} /> <span className="text-ink-400">C</span> <span ref={refs.c} />
        </span>
        <span ref={refs.chg} />
        <span ref={refs.note} className="text-ink-400" />
      </div>
      {/* On a narrow chart the indicator values would cover the candles: they show while the crosshair is in use. */}
      <div ref={refs.ind} className="mt-0.5 flex flex-wrap items-baseline gap-x-3 max-sm:hidden max-sm:group-data-[hovered=true]:flex" />
    </div>
  );
}
