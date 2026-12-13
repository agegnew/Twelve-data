// Plain data shapes shared by every layer. No DOM, no classes: these port 1:1 to Dart/Flutter records.

/** One candle. `time` is the bucket's open time in UTC milliseconds. Prices are plain numbers (chart coordinates). */
export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** One trade or price event from a live feed (for example a Twelve Data WebSocket "price" event). */
export interface Tick {
  time: number;
  price: number;
  volume?: number;
}

/** A point anchored to the data: a time (UTC ms) and a price. Anchoring to time, not to an array index, keeps
 *  drawings on their candle through history loads, timeframe switches and out-of-order inserts. */
export interface Point {
  time: number;
  price: number;
}

export interface LinePoint {
  time: number;
  value: number;
}

export type FeedStatus = 'live' | 'connecting' | 'reconnecting' | 'stale' | 'offline' | 'paused';

/** What one update did to the series. Every incoming event gets exactly one of these, so a host can log or test it. */
export type UpdateKind = 'append' | 'update' | 'insert' | 'duplicate' | 'rejected';
export interface UpdateResult {
  kind: UpdateKind;
  /** Index of the affected bar after the update (-1 when rejected). */
  index: number;
  reason?: 'invalid' | 'empty';
}

/** Running counters about the feed's honesty. Shown in the chart and readable through the API. */
export interface DataQuality {
  bars: number;
  /** Events identical to what the chart already had (ignored). */
  duplicates: number;
  /** Events older than the newest bar (inserted or merged in place). */
  outOfOrder: number;
  /** Events that changed an already-closed bar (provider corrections, late trades). */
  corrections: number;
  /** Events refused as malformed (NaN, high < low, …). */
  rejected: number;
  /** Intervals with no bar inside trading time (gaps in the data, not market closures). */
  missingIntervals: number;
  /** Number of distinct holes. */
  gaps: number;
  /** Wall-clock ms of the last accepted event. */
  lastUpdateAt: number | null;
}

export const emptyQuality = (): DataQuality => ({ bars: 0, duplicates: 0, outOfOrder: 0, corrections: 0, rejected: 0, missingIntervals: 0, gaps: 0, lastUpdateAt: null });
