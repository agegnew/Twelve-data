import type { Bar, SeriesIdentity } from '@trace/contracts';
import { D } from '@trace/engine';
import { INTERVAL_MS, isoSeconds, makeBar, RECONCILED } from './bars.ts';
import type { SeriesBuffer } from './seriesBuffer.ts';
import { barStartMs } from './seriesBuffer.ts';

export const SYNTHETIC_IDENTITY: SeriesIdentity = {
  seriesKey: 'ser_synthetic_demo_1min',
  provider: 'synthetic_fixture',
  symbol: 'DEMO/USD',
  venue: null,
  assetType: 'synthetic',
  currency: 'USD',
  exchangeTimezone: 'UTC',
  interval: '1min',
  sessionPolicy: 'always_open',
  adjustment: 'none',
  priceBasis: 'synthetic_ohlc',
};

/** Small deterministic PRNG so a given start time reproduces the same history. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Cents as an exact 2-decimal string. */
const money = (cents: number) => new D(Math.round(cents)).div(100).toFixed(2);

/**
 * Clearly labelled synthetic feed (provider "synthetic_fixture", symbol DEMO/USD). It produces history,
 * ticks every TRACE_FIXTURE_TICK_MS, aggregates every tick into the forming one-minute bar (so intra-paint
 * extremes survive), ends the bar at the boundary and "reconciles" it a few seconds later the way a provider
 * would. It never claims to be market data.
 */
export class SyntheticFeed {
  private rand: () => number;
  private priceCents = 10_000;
  private trend = 0;
  private timer: NodeJS.Timeout | null = null;
  private forming: { startMs: number; o: number; h: number; l: number; c: number; ticks: number; partial: boolean } | null = null;
  private pendingReconcile: Array<{ dueMs: number; bar: Bar }> = [];
  private readonly intervalMs = INTERVAL_MS['1min']!;

  constructor(
    private readonly buffer: SeriesBuffer,
    private readonly tickMs: number,
    seed = Date.now(),
  ) {
    this.rand = mulberry32(seed);
  }

  start(historyBars = 2000): void {
    const now = Date.now();
    const currentStart = Math.floor(now / this.intervalMs) * this.intervalMs;
    const firstStart = currentStart - historyBars * this.intervalMs;
    const bars: Bar[] = [];
    for (let s = firstStart; s < currentStart; s += this.intervalMs) {
      const o = this.priceCents;
      let h = o;
      let l = o;
      for (let k = 0; k < 12; k++) {
        this.step();
        h = Math.max(h, this.priceCents);
        l = Math.min(l, this.priceCents);
      }
      bars.push(makeBar({ startMs: s, intervalMs: this.intervalMs, open: money(o), high: money(h), low: money(l), close: money(this.priceCents), origin: 'provider_history', quality: RECONCILED }));
    }
    this.buffer.replaceAll(bars);
    this.buffer.setStatus({ transport: 'live', source: 'synthetic_fixture', lastObservationAt: isoSeconds(now), detail: 'Synthetic fixture feed, not market data' });
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Mean-reverting random walk with slowly changing trend, in cents; produces regular SMA crossings. */
  private step(): void {
    if (this.rand() < 0.02) this.trend = (this.rand() - 0.5) * 6;
    const noise = (this.rand() - 0.5) * 18;
    const revert = (10_000 - this.priceCents) * 0.002;
    this.priceCents = Math.max(100, this.priceCents + noise + this.trend + revert);
  }

  private tick(): void {
    const now = Date.now();
    const start = Math.floor(now / this.intervalMs) * this.intervalMs;
    const upserts: Bar[] = [];

    if (this.forming && this.forming.startMs !== start) {
      // Boundary passed: the forming bar is now ended but not yet reconciled.
      const ended = this.barFromForming('interval_ended');
      upserts.push(ended);
      const correction = this.rand() < 0.1;
      const reconciled: Bar = {
        ...ended,
        close: correction ? this.correctedClose(ended) : ended.close,
        origin: 'provider_history',
        quality: { ...RECONCILED, reasons: correction ? ['PROVIDER_CORRECTION'] : [] },
      };
      this.pendingReconcile.push({ dueMs: now + 4000, bar: reconciled });
      this.forming = null;
    }

    this.step();
    const p = Math.round(this.priceCents);
    if (!this.forming) {
      const lastBar = this.buffer.last();
      const partial = !lastBar || barStartMs(lastBar) !== start - this.intervalMs || now - start > this.tickMs * 1.5;
      this.forming = { startMs: start, o: p, h: p, l: p, c: p, ticks: 0, partial };
    }
    const f = this.forming;
    f.h = Math.max(f.h, p);
    f.l = Math.min(f.l, p);
    f.c = p;
    f.ticks++;
    upserts.push(this.barFromForming('forming'));

    const due = this.pendingReconcile.filter((r) => r.dueMs <= now);
    if (due.length) {
      this.pendingReconcile = this.pendingReconcile.filter((r) => r.dueMs > now);
      const changed = this.buffer.upsert(due.map((d) => d.bar), 'reconciliation');
      void changed;
    }
    this.buffer.upsert(upserts, 'live');
    this.buffer.setStatus({ transport: 'live', lastObservationAt: isoSeconds(now) });
  }

  private correctedClose(bar: Bar): string {
    const c = new D(bar.close);
    const nudged = c.plus(this.rand() < 0.5 ? '0.01' : '-0.01');
    const lo = new D(bar.low);
    const hi = new D(bar.high);
    return nudged.lessThan(lo) || nudged.greaterThan(hi) ? bar.close : nudged.toFixed(2);
  }

  private barFromForming(phase: 'forming' | 'interval_ended'): Bar {
    const f = this.forming!;
    return makeBar({
      startMs: f.startMs,
      intervalMs: this.intervalMs,
      open: money(f.o),
      high: money(f.h),
      low: money(f.l),
      close: money(f.c),
      origin: 'stream_aggregate',
      quality: {
        phase,
        observedCoverage: f.partial ? 'partial' : 'continuous_connection',
        reconciliation: 'pending',
        reasons: f.partial ? ['OBSERVATION_BEGAN_AFTER_INTERVAL_START'] : [],
      },
    });
  }
}
