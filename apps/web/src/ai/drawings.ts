// Ask Trace's drawings on the chart: the latest answer's levels and trend lines, until cleared or the series changes.
import type { AgentDrawing } from '@trace/contracts';
import { create } from 'zustand';
import type { AiDrawingSpec } from '../chart/ChartController.ts';
import { getChart, loadOlder, useWorkspace } from '../state/workspace.ts';
import { exposeForTests } from '../devHooks.ts';

export const useDrawings = create<{ items: AgentDrawing[]; hidden: string[] }>(() => ({ items: [], hidden: [] }));
export const drawingKey = (d: AgentDrawing) => JSON.stringify(d);

function render(): void {
  const { items, hidden } = useDrawings.getState();
  const shown = items.filter((d) => !hidden.includes(drawingKey(d)));
  getChart()?.setAiDrawings(shown.length ? toSpec(shown) : null);
}

export function toggleDrawing(key: string): void {
  const h = useDrawings.getState().hidden;
  useDrawings.setState({ hidden: h.includes(key) ? h.filter((k) => k !== key) : [...h, key] });
  render();
}

export function removeDrawing(key: string): void {
  const s = useDrawings.getState();
  useDrawings.setState({ items: s.items.filter((d) => drawingKey(d) !== key), hidden: s.hidden.filter((k) => k !== key) });
  render();
}

function toSpec(items: readonly AgentDrawing[]): AiDrawingSpec {
  const spec: AiDrawingSpec = { lines: [], trends: [], marks: [] };
  for (const d of items) {
    switch (d.kind) {
      case 'line':
        spec.lines.push({ price: Number(d.price), title: d.label, tone: d.tone });
        break;
      case 'zone':
        spec.marks.push({ kind: 'zone', low: Number(d.from), high: Number(d.to), tone: d.tone, label: d.label });
        break;
      case 'trend':
        spec.trends.push({ fromBarId: d.fromBarId, fromPrice: Number(d.fromPrice), toBarId: d.toBarId, toPrice: Number(d.toPrice), title: d.label });
        break;
      case 'circle':
        spec.marks.push({
          kind: 'circle',
          barId: d.barId,
          ...(d.toBarId ? { toBarId: d.toBarId } : {}),
          price: d.price === null ? null : Number(d.price),
          ...(d.low !== undefined && d.high !== undefined ? { low: Number(d.low), high: Number(d.high) } : {}),
          tone: d.tone,
          label: d.label,
        });
        break;
      case 'path':
        spec.marks.push({ kind: 'path', points: d.points.map((q) => ({ barId: q.barId, price: Number(q.price) })), tone: d.tone, label: d.label });
        break;
      case 'arrow':
        spec.marks.push({ kind: 'arrow', barId: d.barId, price: Number(d.price), up: d.direction === 'up', tone: d.tone, label: d.label });
        break;
      case 'text':
        spec.marks.push({ kind: 'text', barId: d.barId, price: Number(d.price), tone: d.tone, label: d.label });
        break;
      case 'box':
        spec.marks.push({ kind: 'box', fromBarId: d.fromBarId, toBarId: d.toBarId, low: Number(d.low), high: Number(d.high), tone: d.tone, label: d.label });
        break;
      case 'highlight':
        spec.marks.push({ kind: 'highlight', fromBarId: d.fromBarId, toBarId: d.toBarId, low: null, high: null, tone: d.tone, label: d.label });
        break;
    }
  }
  return spec;
}

/** Most drawings kept on the chart at once; the oldest go first. */
const MAX_ON_CHART = 40;

/** Adds drawings on top of what is already drawn (an identical drawing is not added twice). */
export function showDrawings(items: readonly AgentDrawing[] | undefined): void {
  if (!items?.length) return;
  const have = useDrawings.getState().items;
  const seen = new Set(have.map((d) => JSON.stringify(d)));
  const added = items.filter((d) => !seen.has(JSON.stringify(d)));
  const next = [...have, ...added].slice(-MAX_ON_CHART);
  useDrawings.setState({ items: next });
  render();
  // Glide the chart to what was just marked, so the eye lands on it.
  if (added.length) getChart()?.frameAi(toSpec(added));
}

export function clearDrawings(): void {
  if (!useDrawings.getState().items.length) return;
  useDrawings.setState({ items: [], hidden: [] });
  getChart()?.setAiDrawings(null);
}

// Drawings belong to the series they were made on.
useWorkspace.subscribe((s, prev) => {
  if (s.seriesKey !== prev.seriesKey) clearDrawings();
});

// Test hook for headless checks of the drawing layer (same-origin scripts only; draws nothing by itself).
exposeForTests({
  __traceShowDrawings: showDrawings,
  __traceResolved: () => getChart()?.debugResolved() ?? null,
  __traceLoadOlder: () => loadOlder(),
  __traceBars: () => ((getChart() as unknown as { source?: { bars: Array<{ id: string; high: string; low: string }> } } | null)?.source?.bars ?? []).map((b) => ({ id: b.id, high: b.high, low: b.low })),
});
