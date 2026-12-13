// Top of the Copilot panel: a plain read of the market structure (no AI needed) and the list of everything drawn
// on the chart, each with show/hide and remove.
import { CallToggle } from '../phone/CallToggle.tsx';
import type { AgentDrawing, Bar } from '@trace/contracts';
import { useMemo } from 'react';
import { userColor, type UserShape } from '../chart/primitives.ts';
import { toneColor } from '../chart/primitives.ts';
import { setTool, toggleShape, removeShape, useUserDraw, currentShapes } from '../draw/userDraw.ts';
import { groupDigits } from '../format.ts';
import { alertsFor, toggleAlert, useAlerts } from '../state/alerts.ts';
import { activeSource, getChart, useWorkspace } from '../state/workspace.ts';
import { drawingKey, removeDrawing, showDrawings, toggleDrawing, useDrawings } from './drawings.ts';

type Structure = {
  headline: string;
  tone: 'bull' | 'bear' | 'flat';
  note: string;
  resistance: string | null;
  support: string | null;
};

const PIVOT = 5;

/**
 * Qualitative read from the last 300 candles: trend from the 20-bar average and its slope, structure from the last
 * swing highs and lows, and the nearest swing high above / low below the last close. Levels are exact candle prices;
 * the floating-point comparisons only choose them.
 */
function readStructure(bars: readonly Bar[]): Structure | null {
  const n = bars.length;
  if (n < 40) return null;
  const from = Math.max(0, n - 300);
  const hi = (i: number) => Number(bars[i]!.high);
  const lo = (i: number) => Number(bars[i]!.low);
  const cl = (i: number) => Number(bars[i]!.close);
  const close = cl(n - 1);
  const sma = (end: number) => {
    let s = 0;
    for (let i = end - 19; i <= end; i++) s += cl(i);
    return s / 20;
  };
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = from + PIVOT; i < n - PIVOT; i++) {
    let h = true;
    let l = true;
    for (let j = i - PIVOT; j <= i + PIVOT && (h || l); j++) {
      if (j === i) continue;
      if (hi(j) > hi(i)) h = false;
      if (lo(j) < lo(i)) l = false;
    }
    if (h) highs.push(i);
    if (l) lows.push(i);
  }
  let res: number | null = null;
  for (const i of highs) if (hi(i) > close && (res === null || hi(i) < hi(res))) res = i;
  let sup: number | null = null;
  for (const i of lows) if (lo(i) < close && (sup === null || lo(i) > lo(sup))) sup = i;

  const now = sma(n - 1);
  const before = sma(n - 11);
  const hh = highs.length >= 2 && hi(highs.at(-1)!) > hi(highs.at(-2)!);
  const hl = lows.length >= 2 && lo(lows.at(-1)!) > lo(lows.at(-2)!);
  const score = (close > now ? 1 : -1) + (now > before ? 1 : -1) + (hh ? 1 : -1) + (hl ? 1 : -1);
  const tone = score >= 2 ? 'bull' : score <= -2 ? 'bear' : 'flat';
  const headline = score >= 3 ? 'Bullish pressure' : score <= -3 ? 'Bearish pressure' : score > 0 ? 'Leaning bullish' : score < 0 ? 'Leaning bearish' : 'Range-bound';
  const toRes = res === null ? Infinity : hi(res) - close;
  const toSup = sup === null ? Infinity : close - lo(sup);
  const note =
    res === null && sup === null
      ? 'No clear swing levels nearby.'
      : res === null
        ? 'Trading above every recent swing high.'
        : sup === null
          ? 'Trading below every recent swing low.'
          : toRes < toSup
            ? 'Price is approaching resistance.'
            : 'Price is leaning on support.';
  return { headline, tone, note, resistance: res === null ? null : bars[res]!.high, support: sup === null ? null : bars[sup]!.low };
}

export function MarketStructure() {
  const version = useWorkspace((s) => s.marketVersion);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const pinned = useWorkspace((s) => s.pinned);
  // A few thousand comparisons: cheap enough to redo on every market update.
  const st = useMemo(() => {
    const src = activeSource();
    return src ? readStructure(src.bars) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, seriesKey, pinned]);
  if (!st) return null;
  const color = st.tone === 'bull' ? 'text-rise' : st.tone === 'bear' ? 'text-fall' : 'text-ink-100';
  const arrow = st.tone === 'bull' ? 'M7 17L17 7M17 7H9M17 7v8' : st.tone === 'bear' ? 'M7 7l10 10M17 17H9M17 17V9' : 'M5 12h14';
  const level = (label: string, value: string | null, tone: 'resistance' | 'support') =>
    value && (
      <div className="group flex items-center gap-1">
        <button
          type="button"
          onClick={() => showDrawings([{ kind: 'line', price: value, label, tone }])}
          title={`Show ${label.toLowerCase()} on the chart`}
          className="flex flex-1 items-center justify-between rounded-lg px-1 py-1 text-[13px] hover:bg-ink-800/70"
        >
          <span className="text-ink-300">{label}</span>
          <span className={`num font-semibold ${tone === 'resistance' ? 'text-fall' : 'text-rise'}`}>
            {groupDigits(value)}
            <span className="ml-1.5 text-2xs font-normal text-ink-400 opacity-0 transition-opacity group-hover:opacity-100">show</span>
          </span>
        </button>
        <AlertBell id={`level:${tone}:${value}`} price={Number(value)} label={`${label.toLowerCase()} ${groupDigits(value)}`} />
        <CallToggle bellId={`level:${tone}:${value}`} price={Number(value)} label={`${label.toLowerCase()} ${groupDigits(value)}`} />
      </div>
    );
  return (
    <section aria-label="Market structure" className={`rounded-2xl border p-4 ${st.tone === 'bull' ? 'border-rise/25 bg-rise/[0.05]' : st.tone === 'bear' ? 'border-fall/25 bg-fall/[0.05]' : 'border-ink-700 bg-ink-950/40'}`}>
      <p className="label-eyebrow">Market structure</p>
      <p className={`mt-1 flex items-center gap-2 text-[22px] font-semibold leading-7 tracking-[-0.02em] ${color}`}>
        {st.headline}
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <path d={arrow} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </p>
      <p className="mt-0.5 text-[13px] text-ink-300">{st.note}</p>
      <div className="mt-3 border-t border-ink-700/60 pt-2">
        {level('Resistance', st.resistance, 'resistance')}
        {level('Support', st.support, 'support')}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------------------------------------ active analysis

const AI_NAME: Record<AgentDrawing['kind'], string> = { line: 'Level', zone: 'Zone', trend: 'Trend line', circle: 'Circle', box: 'Box', arrow: 'Arrow', highlight: 'Highlight', text: 'Note', path: 'Projected path' };
const PEN_NAME: Record<NonNullable<Extract<UserShape, { kind: 'pen' }>['form']>, string> = { loop: 'Circle (freehand)', arrow: 'Arrow (freehand)', line: 'Line (freehand)', path: 'Path (freehand)', head: 'Arrowhead' };
const USER_NAME: Record<UserShape['kind'], string> = { pen: 'Freehand', hline: 'Level', trend: 'Trend line', arrow: 'Arrow', box: 'Zone', circle: 'Circle' };

type Row = { key: string; name: string; color: string; by: 'AI' | 'Agent' | 'You'; hidden: boolean; toggle: () => void; remove: () => void; level?: number };

/** Bell: tell me when the live price crosses this level. */
export function AlertBell({ id, price, label }: { id: string; price: number; label: string }) {
  const on = useAlerts((s) => alertsFor(s.bySeries).some((a) => a.id === id));
  return (
    <button
      type="button"
      onClick={() => toggleAlert(id, price, label)}
      aria-pressed={on}
      aria-label={on ? `Alert set on ${label}: remove it` : `Alert me when the price crosses ${label}`}
      title={on ? 'Alert set: click to remove' : 'Alert me when the price crosses this'}
      className={`grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors ${on ? 'bg-lime/15 text-lime' : 'text-ink-400 opacity-70 hover:bg-ink-800 hover:text-ink-100 group-hover:opacity-100'}`}
    >
      <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function ActiveAnalysis() {
  const ai = useDrawings((s) => s.items);
  const hidden = useDrawings((s) => s.hidden);
  const mine = useUserDraw((s) => currentShapes(s));
  const rows: Row[] = [
    ...ai.map((d): Row => {
      const key = drawingKey(d);
      const tone = 'tone' in d ? d.tone : 'level';
      return { key, name: d.label || AI_NAME[d.kind], color: toneColor(tone), by: d.by === 'agent' ? 'Agent' : 'AI', hidden: hidden.includes(key), toggle: () => toggleDrawing(key), remove: () => removeDrawing(key), level: d.kind === 'line' ? Number(d.price) : undefined };
    }),
    ...mine.filter((s) => !(s.kind === 'pen' && s.form === 'head')).map((s): Row => ({
      key: s.id,
      name: s.kind === 'hline' ? `Level ${getChart()?.formatPrice(s.a.p) ?? s.a.p.toFixed(2)}` : s.kind === 'pen' ? PEN_NAME[s.form ?? 'path'] : USER_NAME[s.kind],
      level: s.kind === 'hline' ? s.a.p : undefined,
      color: userColor(s.color),
      by: 'You',
      hidden: !!s.hidden,
      toggle: () => toggleShape(s.id),
      remove: () => removeShape(s.id),
    })),
  ];
  return (
    <section aria-label="Active analysis">
      <p className="label-eyebrow mb-1.5 px-1">Active analysis</p>
      {rows.length === 0 ? (
        <button type="button" onClick={() => setTool('pen')} className="w-full rounded-xl border border-dashed border-ink-700 px-3 py-2.5 text-left text-[13px] text-ink-400 hover:border-lime/40 hover:text-ink-100">
          Draw on the chart, or ask Trace to mark it.
        </button>
      ) : (
        <ul className="max-h-52 space-y-1 overflow-y-auto">
          {rows.map((r) => (
            <li key={r.key} className={`group flex items-center gap-2.5 rounded-xl border border-ink-700/60 bg-ink-950/40 px-3 py-2 ${r.hidden ? 'opacity-55' : ''}`}>
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: r.color }} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-ink-100">{r.name}</span>
              <span className={`shrink-0 rounded-md px-1.5 text-2xs ${r.by === 'AI' ? 'bg-lime/10 text-lime' : r.by === 'Agent' ? 'bg-[#338ced]/15 text-[#7fb6f5]' : 'bg-ink-800 text-ink-300'}`}>{r.by}</span>
              {r.level !== undefined && Number.isFinite(r.level) && <AlertBell id={`line:${r.key}`} price={r.level} label={r.name} />}
              {r.level !== undefined && Number.isFinite(r.level) && <CallToggle bellId={`line:${r.key}`} price={r.level} label={r.name} />}
              <button type="button" onClick={r.toggle} aria-pressed={!r.hidden} className="shrink-0 rounded-md px-1.5 py-0.5 text-2xs text-ink-400 hover:bg-ink-800 hover:text-ink-100">
                {r.hidden ? 'Hidden' : 'Visible'}
              </button>
              <button type="button" onClick={r.remove} aria-label={`Remove ${r.name}`} className="shrink-0 rounded-md px-1 text-ink-400 opacity-60 hover:bg-fall/15 hover:text-fall group-hover:opacity-100">
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
