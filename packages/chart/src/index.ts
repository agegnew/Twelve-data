// @trace/chart: a small, dependency-free candlestick chart for live market data.
//
//   import { createChart } from '@trace/chart';
//   const chart = createChart(document.getElementById('chart')!, { theme: 'dark' });
//   chart.setData(history, { interval: '1m', symbol: 'BTC/USD' });
//   socket.onmessage = (m) => chart.pushTick(JSON.parse(m.data));   // or chart.update(bar)
//   chart.destroy();
//
// Layers: core/ (pure model, scales, analytics, display list) → render/ (canvas painter) ← input/ (DOM events).
export { createChart } from './chart.ts';
export type { Chart, ChartEvents, CreateChartOptions, DebugCounters } from './chart.ts';
export type { ChartOptions, CrosshairInfo, DataOptions, IndicatorSpec, Layer, LineStyle, Marker, PaneSpec, Rect, Shape, ViewApi } from './core/model.ts';
export type { Bar, DataQuality, FeedStatus, LinePoint, Point, Tick, UpdateKind, UpdateResult } from './core/types.ts';
export type { EchoMatch, EchoOptions, EchoResult, RangeStats } from './core/analytics.ts';
export type { InteractionOptions } from './input/dom.ts';
export type { Prim } from './core/scene.ts';
export type { Theme } from './core/theme.ts';
export { Painter } from './core/scene.ts';
export { DARK, LIGHT } from './core/theme.ts';
export { aggregate, formatInterval, parseInterval } from './core/interval.ts';
export { bollinger, ema, findEchoes, rangeStats, rsi, sma } from './core/analytics.ts';
export { formatCompact, formatDuration, formatPct, formatPrice } from './core/format.ts';
export const VERSION = '1.0.0';
