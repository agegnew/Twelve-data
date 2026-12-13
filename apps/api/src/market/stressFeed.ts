import type { Bar } from '@trace/contracts';
import { makeBar, RECONCILED } from './bars.ts';
import { INTERVAL_MS, isoSeconds } from './intervals.ts';
import type { SeriesBuffer } from './seriesBuffer.ts';
import { barStartMs } from './seriesBuffer.ts';

const LOOP_MS = 16;
const HISTORY_BARS = 1000;
const START_CENTS = 25_000;

/** Exact two-decimal string for a positive integer number of cents (no binary rounding involved). */
function cents(c: number): string {
  const v = Math.max(1, Math.round(c));
  return `${Math.floor(v / 100)}.${String(v % 100).padStart(2, '0')}`;
}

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

/**
 * Stress test series (DEMO-STRESS/USD, synthetic, 1min). While at least one stream client watches it, it emits about
 * `ticksPerSec` synthetic ticks per second, each aggregated into the forming bar and committed as its own buffer
 * revision, so the whole real path (buffer -> /api/v1/stream coalescing -> browser) is exercised. With no watcher it
 * does nothing. History is generated on first use and gaps are filled when watching resumes. Never market data.
 */
export class StressFeed {
  private readonly rand: () => number;
  private priceCents = START_CENTS;
  private timer: NodeJS.Timeout | null = null;
  private lastLoopMs = 0;
  private carry = 0;
  private forming: { startMs: number; o: number; h: number; l: number; c: number } | null = null;
  private windowStartMs = 0;
  private windowTicks = 0;
  private measured = 0;
  totalTicks = 0;
  private readonly intervalMs = INTERVAL_MS['1min'];

  constructor(
    private readonly buffer: SeriesBuffer,
    readonly ticksPerSec: number,
    private readonly now: () => number = Date.now,
    seed = 0x5eed,
  ) {
    this.rand = mulberry32(seed);
  }

  get running(): boolean {
    return this.timer !== null;
  }

  /** Measured ticks in the last full second (0 when idle). */
  get ticksLastSecond(): number {
    return this.running ? this.measured : 0;
  }

  /** History up to the current minute: generated once, then gap-filled when watching resumes. */
  prepare(): void {
    const now = this.now();
    const current = Math.floor(now / this.intervalMs) * this.intervalMs;
    const last = this.buffer.last();
    const lastStart = last ? barStartMs(last) : null;
    if (lastStart === null || current - lastStart > HISTORY_BARS * this.intervalMs) {
      this.forming = null;
      this.buffer.replaceAll(this.history(current - HISTORY_BARS * this.intervalMs, current));
    } else if (lastStart + this.intervalMs < current && (!this.forming || this.forming.startMs < current)) {
      // A gap while nobody watched: close it with generated bars, ending any stale forming bar first.
      const upserts: Bar[] = [];
      if (this.forming) upserts.push(this.formingBar(true));
      this.forming = null;
      upserts.push(...this.history(lastStart + this.intervalMs, current));
      this.buffer.upsert(upserts, 'backfill');
    }
    this.buffer.setStatus({ transport: this.running ? 'live' : 'connecting', source: 'synthetic_fixture', detail: this.detail(), lastObservationAt: this.buffer.status.lastObservationAt ?? isoSeconds(now) });
  }

  /** Starts or stops ticking; the registry calls this whenever the watcher count changes. */
  setActive(active: boolean): void {
    if (active && !this.timer && this.ticksPerSec > 0) {
      this.prepare();
      this.lastLoopMs = this.now();
      this.windowStartMs = this.lastLoopMs;
      this.windowTicks = 0;
      this.carry = 0;
      this.timer = setInterval(() => this.loop(), LOOP_MS);
      this.timer.unref?.();
      this.buffer.setStatus({ transport: 'live', detail: this.detail() });
    } else if (!active && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.measured = 0;
      this.buffer.setStatus({ transport: 'connecting', detail: this.detail() });
    }
  }

  stop(): void {
    this.setActive(false);
  }

  private detail(): string {
    return this.running
      ? `Synthetic stress test · ${this.measured || this.ticksPerSec} ticks/s while watched · not market data`
      : 'Synthetic stress test · idle until watched · not market data';
  }

  private loop(): void {
    const now = this.now();
    const elapsed = Math.max(0, now - this.lastLoopMs);
    this.lastLoopMs = now;
    const due = (elapsed * this.ticksPerSec) / 1000 + this.carry;
    // A stalled event loop must not cause a catch-up storm: at most 200 ms worth of ticks per pass.
    const n = Math.min(Math.floor(due), Math.ceil(this.ticksPerSec / 5));
    this.carry = Math.min(due - n, 1);
    for (let i = 0; i < n; i++) this.tick(now - elapsed + ((i + 1) * elapsed) / n);
    this.windowTicks += n;
    if (now - this.windowStartMs >= 1000) {
      this.measured = Math.round((this.windowTicks * 1000) / (now - this.windowStartMs));
      this.windowStartMs = now;
      this.windowTicks = 0;
      this.buffer.setStatus({ detail: this.detail() });
    }
  }

  private step(scale: number): void {
    const drift = (START_CENTS - this.priceCents) * 0.0005 * scale;
    this.priceCents = Math.max(100, this.priceCents + Math.round((this.rand() - 0.5) * 6 * scale + drift));
  }

  private tick(tMs: number): void {
    this.step(1);
    const p = this.priceCents;
    const start = Math.floor(tMs / this.intervalMs) * this.intervalMs;
    const upserts: Bar[] = [];
    if (this.forming && this.forming.startMs !== start) {
      upserts.push(this.formingBar(true));
      this.forming = null;
    }
    if (!this.forming) this.forming = { startMs: start, o: p, h: p, l: p, c: p };
    const f = this.forming;
    if (p > f.h) f.h = p;
    if (p < f.l) f.l = p;
    f.c = p;
    upserts.push(this.formingBar(false));
    this.buffer.upsert(upserts, 'live');
    this.totalTicks += 1;
    // Whole seconds: status is a coarse freshness signal, not a per-tick message (it is only emitted on change).
    this.buffer.setStatus({ lastObservationAt: isoSeconds(Math.floor(tMs / 1000) * 1000) });
  }

  private formingBar(ended: boolean): Bar {
    const f = this.forming!;
    return makeBar({
      startMs: f.startMs,
      intervalMs: this.intervalMs,
      open: cents(f.o),
      high: cents(f.h),
      low: cents(f.l),
      close: cents(f.c),
      origin: ended ? 'provider_history' : 'stream_aggregate',
      quality: ended ? RECONCILED : { phase: 'forming', observedCoverage: 'continuous_connection', reconciliation: 'pending', reasons: [] },
    });
  }

  private history(fromMs: number, toMs: number): Bar[] {
    const bars: Bar[] = [];
    for (let s = fromMs; s < toMs; s += this.intervalMs) {
      const o = this.priceCents;
      let h = o;
      let l = o;
      for (let k = 0; k < 30; k++) {
        this.step(8);
        h = Math.max(h, this.priceCents);
        l = Math.min(l, this.priceCents);
      }
      bars.push(makeBar({ startMs: s, intervalMs: this.intervalMs, open: cents(o), high: cents(h), low: cents(l), close: cents(this.priceCents), origin: 'provider_history', quality: RECONCILED }));
    }
    return bars;
  }
}
