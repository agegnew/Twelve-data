// Echoes: the past moments on this chart whose shape is closest to the latest candles, and what came next after
// each, replayed from the latest close as faint paths. Computed in the browser by the shared engine (findEchoes) on
// the loaded, settled candles. History, not a forecast: the card says so, and so does the AI.
import { create } from 'zustand';
import type { Bar } from '@trace/contracts';
import { D, type EchoResult, findEchoes } from '@trace/engine';
import { ECHO_COLORS } from '../chart/primitives.ts';
import { activeStore, getChart, useWorkspace } from '../state/workspace.ts';
import { intervalLabel } from '../format.ts';

interface EchoState {
  result: EchoResult | null;
  seriesKey: string | null;
  selected: number | null;
  note: string | null;
}

export const useEchoes = create<EchoState>(() => ({ result: null, seriesKey: null, selected: null, note: null }));

const pct = (v: string) => `${new D(v).gte(0) ? '+' : ''}${new D(v).toFixed(2)}%`;

/** The loaded candles without a still-forming last candle (its close is not final). */
function settledBars(): readonly Bar[] {
  const bars = activeStore()?.bars ?? [];
  let end = bars.length;
  while (end > 0 && bars[end - 1]!.quality.phase === 'forming') end--;
  return end === bars.length ? bars : bars.slice(0, end);
}

/** Finds the echoes of the latest candles and shows them on the chart. Returns what was found. */
export function showEchoes(opts: { window?: number | null; horizon?: number | null } = {}): EchoResult | null {
  const seriesKey = useWorkspace.getState().seriesKey;
  const bars = settledBars();
  if (!seriesKey || !bars.length) return null;
  const result = findEchoes(bars, { window: opts.window ?? 30, horizon: opts.horizon ?? 20 });
  const need = 2 * result.window + result.horizon + 2;
  useEchoes.setState({
    result,
    seriesKey,
    selected: null,
    note: result.status === 'complete' ? null : `Echoes need at least ${need} settled candles; ${bars.length} are loaded. Zoom out to load more history.`,
  });
  // Frame the latest window with room on the right for the echo paths (they run `horizon` candles ahead).
  if (result.status === 'complete') getChart()?.showLast(result.window * 3, result.horizon + 4);
  return result;
}

export function clearEchoes(): void {
  useEchoes.setState({ result: null, seriesKey: null, selected: null, note: null });
}

/** Selects an echo and scrolls the chart to the past moment it matched. */
export function selectEcho(k: number | null): void {
  const { result, selected } = useEchoes.getState();
  const next = selected === k ? null : k;
  useEchoes.setState({ selected: next });
  const e = next === null ? null : result?.echoes[next];
  if (e) getChart()?.scrollToBar(e.toBarId);
}

function render(): void {
  const chart = getChart();
  if (!chart) return;
  const { result, seriesKey, selected } = useEchoes.getState();
  if (!result || result.status !== 'complete' || seriesKey !== useWorkspace.getState().seriesKey || !result.queryFromBarId || !result.queryToBarId) {
    chart.setEchoes(null);
    return;
  }
  chart.setEchoes({
    nowFrom: result.queryFromBarId,
    nowTo: result.queryToBarId,
    selected,
    echoes: result.echoes.map((e, k) => ({ fromBarId: e.fromBarId, toBarId: e.toBarId, ratios: e.path.map(Number), label: `Echo ${k + 1}`, end: pct(e.returnPct) })),
  });
}
useEchoes.subscribe(render);
useWorkspace.subscribe((s, prev) => {
  if (s.seriesKey !== prev.seriesKey && useEchoes.getState().result) clearEchoes();
});

/** One line per echo for the AI and agents (words, ids and exact percentages). */
export function describeEchoes(): string[] {
  const { result } = useEchoes.getState();
  if (!result || result.status !== 'complete') return [];
  return [
    `Echoes on screen (history, not a forecast): the latest ${result.window} candles look most like ${result.echoes.length} past moments; after them, over the next ${result.horizon} candles, ${result.up} rose and ${result.down} fell.`,
    ...result.echoes.map((e, k) => `Echo ${k + 1}: ${e.fromBarId} to ${e.toBarId}, ${Math.round(e.similarity * 100)}% alike; the next ${result.horizon} candles went ${pct(e.returnPct)}.`),
  ];
}

// ------------------------------------------------------------------------------------------------ card

function when(bars: readonly Bar[], id: string): string {
  const b = bars.find((x) => x.id === id);
  if (!b) return id;
  if (b.time.kind === 'session_date') return b.time.date;
  const d = new Date(b.time.timestamp);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC';
}

export function EchoesCard() {
  const result = useEchoes((s) => s.result);
  const seriesKey = useEchoes((s) => s.seriesKey);
  const selected = useEchoes((s) => s.selected);
  const note = useEchoes((s) => s.note);
  const current = useWorkspace((s) => s.seriesKey);
  const interval = activeStore()?.identity?.interval ?? '';
  const live = result && seriesKey === current ? result : null;

  if (!live) {
    return (
      <section aria-label="Echoes" className="rounded-2xl border border-ink-700 bg-ink-950/40 p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="label-eyebrow">Echoes</p>
            <p className="mt-1 text-[13px] text-ink-300">Find past moments shaped like the latest candles, and what came next.</p>
          </div>
          <button type="button" onClick={() => showEchoes()} className="btn-lime shrink-0 rounded-full px-3 py-1.5 text-xs font-semibold">
            Find echoes
          </button>
        </div>
        {note && <p className="mt-2 text-xs text-warn">{note}</p>}
      </section>
    );
  }

  const bars = activeStore()?.bars ?? [];
  return (
    <section aria-label="Echoes" className="rounded-2xl border border-ink-700 bg-ink-950/40 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="label-eyebrow">Echoes</p>
          <p className="mt-1 text-[13px] leading-5 text-ink-200">
            The last {live.window} candles ({intervalLabel(interval)}) look most like these past moments. After each, over {live.horizon} candles:{' '}
            <span className="text-rise">{live.up} rose</span>, <span className="text-fall">{live.down} fell</span>.
          </p>
        </div>
        <button type="button" onClick={clearEchoes} aria-label="Hide echoes" title="Hide echoes" className="rounded-md px-1.5 text-ink-400 hover:bg-ink-800 hover:text-ink-100">
          ×
        </button>
      </div>
      <ul className="mt-2 space-y-1">
        {live.echoes.map((e, k) => (
          <li key={e.toBarId}>
            <button
              type="button"
              onClick={() => selectEcho(k)}
              aria-pressed={selected === k}
              title="Show this moment on the chart"
              className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-ink-800/70 ${selected === k ? 'bg-ink-800/70' : ''}`}
            >
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: ECHO_COLORS[k % ECHO_COLORS.length] }} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-ink-200">{when(bars, e.toBarId)}</span>
              <span className="text-2xs text-ink-400">{Math.round(e.similarity * 100)}% alike</span>
              <span className={`num w-16 text-right font-semibold ${new D(e.returnPct).gte(0) ? 'text-rise' : 'text-fall'}`}>{pct(e.returnPct)}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-2xs leading-4 text-ink-400">History, not a forecast. Shape match on {live.scanned} past windows of the loaded candles.</p>
    </section>
  );
}
