// The person's own chart drawings: pen strokes, lines, arrows, boxes and circles, kept per series and in
// localStorage. Ask Trace reads them (described in words with candle ids and prices) so "is this bullish?" works.
import { create } from 'zustand';
import type { DrawPt, UserColor, UserShape } from '../chart/primitives.ts';
import type { Bar } from '@trace/contracts';
import { D, levelStats, pctChange, summarizeRange } from '@trace/engine';
import { activeStore, getChart, useWorkspace } from '../state/workspace.ts';
import { classifyStroke, direction, isArrowHead, type StrokeRead } from './recognize.ts';
import { exposeForTests } from '../devHooks.ts';

export type DrawTool = 'none' | 'pen' | 'hline' | 'trend' | 'arrow' | 'box' | 'circle' | 'eraser';

interface DrawState {
  tool: DrawTool;
  color: UserColor;
  bySeries: Record<string, UserShape[]>;
  draft: UserShape | null;
  hover: string | null;
  /** Set when something new was drawn since the last question, so Copilot offers to ask about it. */
  fresh: boolean;
}

// v2: points are pinned to candle ids (v1 stored bar indexes, which moved when history loaded).
const STORAGE_KEY = 'trace.draw.v2';
const MAX_PER_SERIES = 60;

const isPt = (p: unknown): p is DrawPt => {
  const q = p as DrawPt | null;
  return !!q && typeof q.id === 'string' && Number.isFinite(q.o) && Number.isFinite(q.p);
};
const isShape = (s: unknown): s is UserShape => {
  const v = s as UserShape | null;
  if (!v || typeof v.id !== 'string' || typeof v.color !== 'string') return false;
  if (v.kind === 'pen') return Array.isArray(v.pts) && v.pts.length > 0 && v.pts.every(isPt);
  if (v.kind === 'hline') return isPt(v.a);
  return ['trend', 'arrow', 'box', 'circle'].includes(v.kind) && isPt(v.a) && isPt(v.b);
};

/** Stored drawings, keeping only well-formed shapes (a damaged entry never breaks the chart). */
function load(): Record<string, UserShape[]> {
  try {
    const v = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, UserShape[]> = {};
    for (const [k, list] of Object.entries(v as Record<string, unknown>)) if (Array.isArray(list)) out[k] = list.filter(isShape);
    return out;
  } catch {
    return {};
  }
}

export const useUserDraw = create<DrawState>(() => ({ tool: 'none', color: 'bull', bySeries: load(), draft: null, hover: null, fresh: false }));

const key = () => useWorkspace.getState().seriesKey ?? '';
const EMPTY: UserShape[] = [];
export const currentShapes = (s: DrawState = useUserDraw.getState()): UserShape[] => s.bySeries[key()] ?? EMPTY;

function save(bySeries: Record<string, UserShape[]>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bySeries));
  } catch {
    /* storage full or blocked: drawings still live for this page */
  }
}

function setShapes(next: UserShape[], fresh?: boolean) {
  const bySeries = { ...useUserDraw.getState().bySeries, [key()]: next.slice(-MAX_PER_SERIES) };
  useUserDraw.setState({ bySeries, ...(fresh === undefined ? {} : { fresh }) });
  save(bySeries);
}

export function setTool(tool: DrawTool): void {
  useUserDraw.setState((s) => ({ tool: s.tool === tool ? 'none' : tool, draft: null, hover: null }));
}
export const setColor = (color: UserColor) => useUserDraw.setState({ color });
export const undoShape = () => setShapes(currentShapes().slice(0, -1));
export const clearShapes = () => setShapes([], false);
export const removeShape = (id: string) => setShapes(currentShapes().filter((s) => s.id !== id));
export const toggleShape = (id: string) => setShapes(currentShapes().map((s) => (s.id === id ? { ...s, hidden: !s.hidden } : s)));
export const setHover = (hover: string | null) => useUserDraw.getState().hover !== hover && useUserDraw.setState({ hover });
export const markAsked = () => useUserDraw.setState({ fresh: false });

let seq = 0;
const newId = () => `u${Date.now().toString(36)}${(seq++).toString(36)}`;

/** Starts a stroke or shape at a chart point. */
export function beginDraft(pt: DrawPt): void {
  const { tool, color } = useUserDraw.getState();
  const id = newId();
  const draft: UserShape | null =
    tool === 'pen' ? { id, kind: 'pen', color, pts: [pt] } : tool === 'hline' ? { id, kind: 'hline', color, a: pt } : tool === 'trend' || tool === 'arrow' || tool === 'box' || tool === 'circle' ? { id, kind: tool, color, a: pt, b: pt } : null;
  useUserDraw.setState({ draft });
}

export function moveDraft(pt: DrawPt): void {
  const d = useUserDraw.getState().draft;
  if (!d) return;
  useUserDraw.setState({ draft: d.kind === 'pen' ? { ...d, pts: [...d.pts, pt] } : d.kind === 'hline' ? { ...d, a: pt } : { ...d, b: pt } });
}

export function commitDraft(): void {
  let d = useUserDraw.getState().draft;
  useUserDraw.setState({ draft: null });
  if (!d) return;
  const chart = getChart();
  const span = d.kind === 'pen' || d.kind === 'hline' || !chart ? null : Math.abs((chart.indexOf(d.a) ?? 0) - (chart.indexOf(d.b) ?? 0));
  const tiny = d.kind === 'pen' ? d.pts.length < 2 : d.kind === 'hline' ? false : span !== null && span < 0.3 && d.a.p === d.b.p;
  if (tiny) return;
  let shapes = currentShapes();
  if (d.kind === 'pen') {
    const read = readPen(d.pts);
    if (read) {
      d = { ...d, form: read.form, tip: read.tip, keys: read.keys, dir: read.dir };
      // A small "V" at the end of the previous stroke turns that stroke into an arrow.
      const prev = shapes.at(-1);
      const prevPx = prev?.kind === 'pen' && (prev.form === 'line' || prev.form === 'path') ? pixels(prev.pts) : null;
      const headPx = pixels(d.pts);
      if (prev?.kind === 'pen' && prevPx && headPx && isArrowHead(headPx, prevPx)) {
        const tip = prev.pts.length - 1;
        shapes = [...shapes.slice(0, -1), { ...prev, form: 'arrow', tip, keys: [0, tip], dir: direction(prevPx[0]!, prevPx[tip]!) }];
        d = { ...d, form: 'head' };
      }
    }
  }
  setShapes([...shapes, d], true);
}

function pixels(pts: DrawPt[]): Array<[number, number]> | null {
  const chart = getChart();
  if (!chart) return null;
  const out: Array<[number, number]> = [];
  for (const p of pts) {
    const q = chart.toPixel(p);
    if (!q) return null;
    out.push(q);
  }
  return out;
}

function readPen(pts: DrawPt[]): StrokeRead | null {
  const px = pixels(pts);
  return px ? classifyStroke(px) : null;
}

// ------------------------------------------------------------------------------------------------ chart sync

export function renderUserDrawings(): void {
  const s = useUserDraw.getState();
  getChart()?.setUserDrawings(currentShapes(s), s.draft, s.tool === 'eraser' ? s.hover : null);
}
useUserDraw.subscribe(renderUserDrawings);
useWorkspace.subscribe((s, prev) => {
  if (s.seriesKey !== prev.seriesKey) {
    useUserDraw.setState({ draft: null, hover: null, fresh: false });
    renderUserDrawings();
  }
});

// ------------------------------------------------------------------------------------------------ words for the AI

const COLOR_WORD: Record<UserColor, string> = { bull: 'green (bullish)', bear: 'red (bearish)', mark: 'blue', ink: 'white' };
const SHAPE_WORD: Record<string, string> = { loop: 'freehand circle', arrow: 'freehand arrow', line: 'freehand line', path: 'freehand path', hline: 'level line', trend: 'trend line', box: 'box', circle: 'circle', arrowTool: 'arrow' };

const hhmm = (b: Bar) => (b.time.kind === 'instant' ? `${b.time.timestamp.slice(11, 16)} UTC` : b.time.date);
const pct = (v: string | null) => (v === null ? null : `${new D(v).gte(0) ? '+' : ''}${new D(v).toFixed(2)}%`);

/** Where a stored point sits, in the words the analyst draws with. */
function where(pt: DrawPt, withTime = true): string {
  const chart = getChart();
  const at = chart?.barOfPt(pt);
  if (!at) return 'a candle that is not loaded';
  if ('before' in at) return 'before the loaded history';
  if ('after' in at) return `last+${at.after} (${at.after} candles after the latest: a projection)`;
  return withTime ? `${at.bar.id} (${hhmm(at.bar)})` : at.bar.id;
}

/** The loaded-candle index span a drawing covers (clamped to loaded candles), plus how far it reaches past the latest. */
function spanOf(s: UserShape): { from: number; to: number; ahead: number } | null {
  const chart = getChart();
  if (!chart) return null;
  const pts = s.kind === 'pen' ? s.pts : s.kind === 'hline' ? [s.a] : [s.a, s.b];
  const ls = pts.map((p) => chart.indexOf(p)).filter((l): l is number => l !== null);
  const n = chart.loadedBars().length;
  if (!ls.length || !n) return null;
  const lo = Math.round(Math.min(...ls));
  const hi = Math.round(Math.max(...ls));
  return { from: Math.max(0, Math.min(lo, n - 1)), to: Math.max(0, Math.min(hi, n - 1)), ahead: Math.max(0, hi - (n - 1)) };
}

function kindWord(s: UserShape): string {
  if (s.kind === 'pen') return SHAPE_WORD[s.form ?? 'path']!;
  if (s.kind === 'arrow') return SHAPE_WORD.arrowTool!;
  return SHAPE_WORD[s.kind]!;
}

/** One line per drawing, oldest first, in the vocabulary the analyst draws with: candle ids, UTC times, prices. */
export function describeUserDrawings(opts: { fresh?: boolean } = {}): string[] {
  const chart = getChart();
  if (!chart) return [];
  const P = (p: number) => chart.formatPrice(p);
  const shapes = currentShapes().filter((s) => !s.hidden && !(s.kind === 'pen' && s.form === 'head'));
  return shapes.map((s, k) => {
    const newest = k === shapes.length - 1;
    const who = `The person drew${newest ? (opts.fresh ? ' (newest, just drawn: this is what they mean by "this")' : ' (newest)') : ''} a ${COLOR_WORD[s.color]} ${kindWord(s)}`;
    if (s.kind === 'hline') return `${who} at ${P(s.a.p)}`;
    if (s.kind === 'pen') {
      const ps = s.pts.map((p) => p.p);
      const lo = Math.min(...ps);
      const hi = Math.max(...ps);
      const first = s.pts[0]!;
      const last = s.pts[s.pts.length - 1]!;
      const span = spanOf(s);
      const l1 = span ? `${where(s.pts.reduce((a, b) => ((chart.indexOf(a) ?? 0) <= (chart.indexOf(b) ?? 0) ? a : b)))}` : where(first);
      const l2 = span ? `${where(s.pts.reduce((a, b) => ((chart.indexOf(a) ?? 0) >= (chart.indexOf(b) ?? 0) ? a : b)))}` : where(last);
      const form = s.form ?? 'path';
      if (form === 'loop') return `${who} around ${l1} to ${l2}, between ${P(lo)} and ${P(hi)}`;
      if (form === 'arrow') {
        const tip = s.pts[s.tip ?? s.pts.length - 1] ?? last;
        const way = s.dir === 'right' ? 'sideways' : s.dir === 'left' ? 'back in time' : (s.dir ?? (tip.p >= first.p ? 'up' : 'down'));
        return `${who} pointing ${way} from ${where(first)} at ${P(first.p)} to ${where(tip)} at ${P(tip.p)}`;
      }
      if (form === 'line') {
        if (s.dir === 'right' || s.dir === 'left') return `${who}, flat (a level) near ${P((first.p + last.p) / 2)} from ${l1} to ${l2}`;
        const [a, b] = (chart.indexOf(first) ?? 0) <= (chart.indexOf(last) ?? 0) ? [first, last] : [last, first];
        return `${who} ${b.p > a.p ? 'rising' : b.p < a.p ? 'falling' : 'flat'} from ${where(a)} at ${P(a.p)} to ${where(b)} at ${P(b.p)}`;
      }
      const keys = (s.keys?.length ? s.keys : [0, s.pts.length - 1]).map((i) => s.pts[i]).filter((p): p is DrawPt => !!p).slice(0, 5);
      const route = keys.map((p) => `${where(p, false).replace(/ \(.*\)$/, '')} at ${P(p.p)}`).join(' -> ');
      return `${who} (${last.p > first.p ? 'ending higher' : last.p < first.p ? 'ending lower' : 'ending level'}): ${route}`;
    }
    const [a, b] = (chart.indexOf(s.a) ?? 0) <= (chart.indexOf(s.b) ?? 0) ? [s.a, s.b] : [s.b, s.a];
    if (s.kind === 'box' || s.kind === 'circle') return `${who} over ${where(a)} to ${where(b)}, ${P(Math.min(s.a.p, s.b.p))} to ${P(Math.max(s.a.p, s.b.p))}`;
    if (s.kind === 'arrow') return `${who} from ${where(s.a)} at ${P(s.a.p)} pointing ${s.b.p >= s.a.p ? 'up' : 'down'} to ${where(s.b)} at ${P(s.b.p)}`;
    return `${who} from ${where(a)} at ${P(a.p)} to ${where(b)} at ${P(b.p)} (${b.p > a.p ? 'rising' : b.p < a.p ? 'falling' : 'flat'})`;
  });
}

/**
 * Exact facts (from the engine, in decimals) about the candles under the person's newest drawing, so "what do you
 * think of this?" has a concrete answer: what those candles did, and where price is now against them.
 */
export function newestDrawingFacts(): string[] {
  const chart = getChart();
  if (!chart) return [];
  const bars = chart.loadedBars();
  const s = currentShapes()
    .filter((x) => !x.hidden && !(x.kind === 'pen' && x.form === 'head'))
    .at(-1);
  if (!s || !bars.length) return [];
  const latest = bars[bars.length - 1]!;
  const P = (v: string) => chart.formatPrice(Number(v));
  if (s.kind === 'hline' || (s.kind === 'pen' && s.form === 'line' && (s.dir === 'right' || s.dir === 'left'))) {
    const price = chart.formatPrice(s.kind === 'hline' ? s.a.p : (s.pts[0]!.p + s.pts[s.pts.length - 1]!.p) / 2);
    const vis = chart.visibleBars() ?? { from: 0, to: bars.length - 1 };
    const st = levelStats(bars, price, vis.from, vis.to);
    if (!st) return [];
    const last = st.lastTouchBarId ? bars.find((b) => b.id === st.lastTouchBarId) : undefined;
    return [
      `About their newest drawing (the level ${price}): ${st.touches} of the ${vis.to - vis.from + 1} candles on screen touched it${last ? `, the last at ${last.id} (${hhmm(last)})` : ''}; the latest close ${P(latest.close)} is ${st.latestSide} it (${pct(st.distancePct)}).`,
    ];
  }
  const span = spanOf(s);
  if (!span) return [];
  const sum = summarizeRange(bars, span.from, span.to);
  if (!sum) return [];
  const a = bars[span.from]!;
  const b = bars[span.to]!;
  const lines = [
    `About their newest drawing: the ${sum.count} candle${sum.count === 1 ? '' : 's'} under it (${hhmm(a)} to ${hhmm(b)}) went ${sum.direction} ${pct(sum.changePct) ?? ''} (open ${P(sum.open)}, close ${P(sum.close)}); high ${P(sum.high)} at ${sum.highBarId}, low ${P(sum.low)} at ${sum.lowBarId}.`,
    `Since then: the latest close ${P(sum.latestClose)} is ${sum.latestVsSpan === 'inside' ? 'inside that range' : `${sum.latestVsSpan} that range`}${sum.sincePct !== null ? ` (${pct(sum.sincePct)} since)` : ''}.`,
  ];
  if (span.ahead > 0) {
    const pts = s.kind === 'pen' ? s.pts : [s.a, s.b];
    const end = pts.reduce((x, y) => ((chart.indexOf(x) ?? 0) >= (chart.indexOf(y) ?? 0) ? x : y));
    const endPrice = chart.formatPrice(end.p);
    const move = pctChange(new D(latest.close), new D(endPrice));
    lines.push(`It reaches ${span.ahead} candles past the latest (their forecast), ending at ${endPrice}, ${move ? pct(move.toString()) : ''} from the latest close.`);
  }
  return lines;
}

/** What the person has on screen: timeframe, the visible window and the latest candle. */
export function viewLine(): string | null {
  const chart = getChart();
  const st = activeStore();
  if (!chart || !st?.identity) return null;
  const bars = chart.loadedBars();
  const vis = chart.visibleBars();
  if (!bars.length || !vis) return null;
  const a = bars[vis.from]!;
  const b = bars[vis.to]!;
  const latest = bars[bars.length - 1]!;
  return `View: the person is looking at ${st.identity.symbol} on the ${st.identity.interval} chart (one candle = ${st.identity.interval}); on screen are ${vis.to - vis.from + 1} candles from ${a.id} (${hhmm(a)}) to ${b.id} (${hhmm(b)}); the latest candle is ${latest.id} (${hhmm(latest)})${vis.to < bars.length - 1 ? ', which is off screen to the right' : ''}.`;
}

// Test hook for headless checks: what Copilot would be told about the person's drawings.
exposeForTests({ __traceDescribeUser: () => [viewLine(), ...describeUserDrawings({ fresh: useUserDraw.getState().fresh }), ...newestDrawingFacts()].filter(Boolean) });
