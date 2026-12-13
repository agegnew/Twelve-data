// Exchange → screen latency: from the exchange's own trade time to the paint that shows it. Frames from the exchange
// trade bridge carry `sourceTime` (the newest trade folded in) and `sentAt` (server clock); the browser converts its
// paint time to the server clock with an offset measured against /api/v1/time (best of a few round trips). Two
// honest caveats are reported with the numbers: the clock offset is known only to ±(round trip / 2), and the
// exchange and server clocks are assumed synchronised (both use NTP; the error is usually a few ms).
import { percentile } from './perf.ts';
import { exposeForTests } from '../devHooks.ts';

interface Pending {
  seriesKey: string;
  source: number;
  sentAt: number;
  recv: number;
  ready: boolean;
}

const MAX = 400;
const e2e: number[] = [];
const serverLeg: number[] = [];
const browserLeg: number[] = [];
let pending: Pending[] = [];
let offset: number | null = null;
let uncertainty: number | null = null;
let syncedAt = 0;
let syncing = false;
let lastSampleAt = 0;
/** Deltas queue behind the initial snapshot download right after a (re)connect; those measure the download, not the pipeline. */
const WARM_UP_MS = 5000;
let lastDeltaAt = 0;
let warmUntil = 0;

const push = (ring: number[], v: number) => {
  ring.push(v);
  if (ring.length > MAX) ring.shift();
};
const epochNow = (perfNow: number) => performance.timeOrigin + perfNow;

/** A delta with exchange timing reached the browser (called just before it is applied to the store). */
export function noteDelta(seriesKey: string, sourceTime: number, sentAt: number): void {
  if (!Number.isFinite(sourceTime) || !Number.isFinite(sentAt)) return;
  const now = performance.now();
  if (now - lastDeltaAt > 10_000) warmUntil = now + WARM_UP_MS; // first delta, or the stream was quiet: a (re)connect
  lastDeltaAt = now;
  if (now < warmUntil) return;
  // Entries for a series that is not on screen never get painted; drop anything that waited too long.
  if (pending.length) pending = pending.filter((p) => now - p.recv < 2000);
  if (pending.length < 256) pending.push({ seriesKey, source: sourceTime, sentAt, recv: now, ready: false });
  if (offset === null || Date.now() - syncedAt > 60_000) void syncClock();
}

/** The chart applied everything received so far for the series it shows; the next main paint shows it. */
export function applied(seriesKey: string | undefined): void {
  for (const p of pending) if (p.seriesKey === seriesKey) p.ready = true;
}

/** Called from inside the chart's main-canvas paint. */
export function painted(perfNow: number): void {
  if (!pending.length) return;
  if (offset === null) {
    // No clock yet: these paints cannot be measured, and counting them later would overstate latency.
    pending = pending.filter((p) => !p.ready);
    return;
  }
  const keep: Pending[] = [];
  for (const p of pending) {
    if (!p.ready) {
      keep.push(p);
      continue;
    }
    // A frame that waited for a hidden tab to paint measures the tab, not the pipeline.
    if (perfNow - p.recv > 2000) continue;
    const paintServer = epochNow(perfNow) + offset;
    const total = paintServer - p.source;
    // Discard nonsense (a clock jump, a frame from before a sleep): it would only poison the percentiles.
    if (total < 0 || total > 60_000) continue;
    push(e2e, total);
    push(serverLeg, p.sentAt - p.source);
    push(browserLeg, paintServer - p.sentAt);
    lastSampleAt = Date.now();
  }
  pending = keep;
}

/** Estimates the browser→server clock offset from the fastest of a few round trips. */
export async function syncClock(): Promise<void> {
  if (syncing) return;
  syncing = true;
  try {
    let best: { rtt: number; off: number } | null = null;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = await fetch('/api/v1/time', { cache: 'no-store', credentials: 'same-origin' });
      const t1 = performance.now();
      if (!r.ok) continue;
      const { serverTime } = (await r.json()) as { serverTime: number };
      const rtt = t1 - t0;
      const off = serverTime - epochNow((t0 + t1) / 2);
      if (!best || rtt < best.rtt) best = { rtt, off };
    }
    if (best) {
      offset = best.off;
      uncertainty = best.rtt / 2;
      syncedAt = Date.now();
    }
  } catch {
    /* no clock: the meter shows nothing rather than a wrong number */
  } finally {
    syncing = false;
  }
}

export interface ExchangeLatency {
  samples: number;
  p50: number | null;
  p95: number | null;
  serverP50: number | null;
  serverP95: number | null;
  browserP50: number | null;
  browserP95: number | null;
  /** ± ms on every number, from the clock-offset estimate. */
  uncertainty: number | null;
  /** Whether a sample arrived in the last 10 s (the source is streaming trades right now). */
  live: boolean;
  /** Whether frames with exchange timing are arriving (true during the warm-up too). */
  streaming: boolean;
}

export function exchangeLatency(): ExchangeLatency {
  return {
    samples: e2e.length,
    p50: percentile(e2e, 50),
    p95: percentile(e2e, 95),
    serverP50: percentile(serverLeg, 50),
    serverP95: percentile(serverLeg, 95),
    browserP50: percentile(browserLeg, 50),
    browserP95: percentile(browserLeg, 95),
    uncertainty,
    live: Date.now() - lastSampleAt < 10_000,
    streaming: lastDeltaAt > 0 && performance.now() - lastDeltaAt < 10_000,
  };
}

/** Test hook: how many measurements exist. */
exposeForTests({ __traceExchangeLatency: exchangeLatency });
