// Pure indicator maths for the chart worker. Every value comes from the shared engine; this module only decides
// which slice of closes the engine sees, so a partial recompute returns exactly what a full pass would.
import { bollingerSeries, emaSeries, rsiSeries, smaSeries, type BollingerPoint } from '@trace/engine';

export type ComputeSpec =
  | { key: string; kind: 'sma' | 'ema' | 'rsi'; period: number }
  | { key: string; kind: 'bbands'; period: number; k: string };

export type SeriesValues =
  | { kind: 'line'; values: Array<string | null> }
  | { kind: 'band'; values: Array<BollingerPoint | null> };

/**
 * Windowed indicators depend only on the last `period` closes, so the engine run over that window gives the same
 * decimal as a full pass. EMA and RSI are recursive: their value depends on where the history starts, so the engine
 * must see the whole series.
 */
export function isWindowed(spec: ComputeSpec): boolean {
  return spec.kind === 'sma' || spec.kind === 'bbands';
}

/** Values for indices [from, to) of `closes`. */
export function computeRange(spec: ComputeSpec, closes: readonly string[], from: number, to: number = closes.length): SeriesValues {
  const end = Math.min(to, closes.length);
  const start = isWindowed(spec) ? Math.max(0, from - spec.period + 1) : 0;
  const input = start === 0 && end === closes.length ? closes : closes.slice(start, end);
  const offset = from - start;
  switch (spec.kind) {
    case 'sma':
      return { kind: 'line', values: smaSeries(input, spec.period).slice(offset) };
    case 'ema':
      return { kind: 'line', values: emaSeries(input, spec.period).slice(offset) };
    case 'rsi':
      return { kind: 'line', values: rsiSeries(input, spec.period).slice(offset) };
    case 'bbands':
      return { kind: 'band', values: bollingerSeries(input, spec.period, spec.k).slice(offset) };
  }
}
