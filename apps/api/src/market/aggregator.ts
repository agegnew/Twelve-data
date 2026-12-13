import type { Bar } from '@trace/contracts';
import { bucketBar, maxDec, minDec } from './bars.ts';
import type { Bucket } from './intervals.ts';

/**
 * One observation of the market: a stream tick (open = high = low = close = price) or a finer provider bar
 * (a polled 1-minute bar feeding a 5-minute or daily bar). tMs orders closes; extremes never depend on order.
 */
export interface Observation {
  tMs: number;
  open: string;
  high: string;
  low: string;
  close: string;
}

export function tickObservation(price: string, tMs: number): Observation {
  return { tMs, open: price, high: price, low: price, close: price };
}

/** A provisional bar being built from observations: open first, high max, low min, close last. */
export interface FormingState {
  bucket: Bucket;
  open: string;
  high: string;
  low: string;
  close: string;
  lastObsMs: number;
  /** True when observation started after the interval began, so the open may not be the interval's open. */
  partial: boolean;
}

export function startState(bucket: Bucket, obs: Observation, coversStart: boolean): FormingState {
  return { bucket, open: obs.open, high: obs.high, low: obs.low, close: obs.close, lastObsMs: obs.tMs, partial: !coversStart };
}

/**
 * Continues from a bar already in the buffer (a provider row from history, or our own earlier aggregate).
 * A provider row knows the true open, so the result is not partial; our own aggregate keeps its coverage flag.
 */
export function seedFromBar(bucket: Bucket, bar: Bar): FormingState {
  const partial = bar.origin === 'stream_aggregate' ? bar.quality.observedCoverage === 'partial' : false;
  return { bucket, open: bar.open, high: bar.high, low: bar.low, close: bar.close, lastObsMs: 0, partial };
}

/** Folds one observation in. Late observations widen extremes but never move the close backwards in time. */
export function fold(state: FormingState, obs: Observation, updateClose = true): FormingState {
  state.high = maxDec(state.high, obs.high);
  state.low = minDec(state.low, obs.low);
  if (updateClose && obs.tMs >= state.lastObsMs) {
    state.close = obs.close;
    state.lastObsMs = obs.tMs;
  }
  return state;
}

export function stateToBar(state: FormingState, phase: 'forming' | 'interval_ended'): Bar {
  return bucketBar(state.bucket, state, null, 'stream_aggregate', {
    phase,
    observedCoverage: state.partial ? 'partial' : 'continuous_connection',
    reconciliation: 'pending',
    reasons: state.partial ? ['OBSERVATION_BEGAN_AFTER_INTERVAL_START'] : [],
  });
}
