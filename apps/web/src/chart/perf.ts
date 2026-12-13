// Rendering measurements for the speed HUD. Everything is measured on the browser's own clock
// (performance.now()): from the moment a market update reaches the chart to the paint that shows it.
import { D } from '@trace/engine';

/** Fixed-size ring of timestamps or durations; old entries are overwritten, never shifted. */
class Ring {
  private buf: Float64Array;
  private head = 0;
  private size = 0;
  constructor(capacity: number) {
    this.buf = new Float64Array(capacity);
  }
  push(v: number) {
    this.buf[this.head] = v;
    this.head = (this.head + 1) % this.buf.length;
    if (this.size < this.buf.length) this.size++;
  }
  /** Values newest first. */
  *recent(): Generator<number> {
    for (let k = 1; k <= this.size; k++) yield this.buf[(this.head - k + this.buf.length) % this.buf.length]!;
  }
  countSince(t: number): number {
    let n = 0;
    for (const v of this.recent()) {
      if (v < t) break;
      n++;
    }
    return n;
  }
  values(): number[] {
    return [...this.recent()];
  }
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

export interface PerfSnapshot {
  fps: number;
  ticksPerSec: number;
  paintsPerSec: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  ticksPerPaint: number | null;
  /** Main-thread time spent applying one frame's changes to the chart. */
  lastFlushMs: number;
  p95FlushMs: number | null;
  timeToFirstCandleMs: number | null;
  extremesChecked: number;
  extremesMismatched: number;
}

interface Extremes {
  high: string;
  low: string;
}

const WINDOW_MS = 1000;
const LATENCY_SAMPLES = 600;

export class PerfMeter {
  private ticks = new Ring(8192);
  private paints = new Ring(512);
  private frames = new Ring(512);
  private flushes = new Ring(240);
  private latency = new Ring(LATENCY_SAMPLES);
  private paintTicks = new Ring(512);
  private paintTickTimes = new Ring(512);
  /** Receive times of changes applied to the chart but not painted yet. */
  private awaiting: number[] = [];
  private lastFlushMs = 0;
  private firstCandleAt: number | null = null;
  private wantFirstCandle = false;
  private extremes = new Map<string, Extremes>();
  private checked = 0;
  private mismatched = 0;
  private fpsFrame = 0;
  private lastPolled = Number.NEGATIVE_INFINITY;

  /** A market update reached the chart. */
  tick(now: number) {
    this.ticks.push(now);
  }

  /** Changes received at these times were just applied to the chart; the next paint shows them. */
  applied(receivedAt: number[], flushMs: number) {
    if (this.awaiting.length < 10_000) this.awaiting.push(...receivedAt);
    this.lastFlushMs = flushMs;
    this.flushes.push(flushMs);
  }

  /** setData with at least one bar was just applied: the next paint is the first candle on screen. */
  expectFirstCandle() {
    if (this.firstCandleAt === null) this.wantFirstCandle = true;
  }

  /** Called from inside the chart's main-canvas paint. */
  painted(now: number) {
    this.paints.push(now);
    if (this.wantFirstCandle) {
      this.wantFirstCandle = false;
      this.firstCandleAt = now; // performance.now() counts from navigation start
    }
    if (!this.awaiting.length) return;
    for (const t of this.awaiting) this.latency.push(now - t);
    this.paintTicks.push(this.awaiting.length);
    this.paintTickTimes.push(now);
    this.awaiting = [];
  }

  /**
   * Records every observed high/low of a still-forming bar. Coalescing must never lose an extreme, so the painted
   * candle has to carry the highest high and lowest low ever observed for it. A provider-reconciled bar is the
   * authority and restarts the record.
   */
  observe(barId: string, high: string, low: string, reconciled: boolean) {
    const seen = this.extremes.get(barId);
    if (!seen || reconciled) {
      this.extremes.set(barId, { high, low });
      if (this.extremes.size > 16) this.extremes.delete(this.extremes.keys().next().value!);
      return;
    }
    if (new D(high).greaterThan(seen.high)) seen.high = high;
    if (new D(low).lessThan(seen.low)) seen.low = low;
  }

  /** Compares the bar the chart is about to paint with every extreme observed for it. */
  checkPainted(barId: string, high: string, low: string) {
    const seen = this.extremes.get(barId);
    if (!seen) return;
    this.checked++;
    if (new D(high).lessThan(seen.high) || new D(low).greaterThan(seen.low)) this.mismatched++;
  }

  snapshot(now: number): PerfSnapshot {
    this.lastPolled = now;
    this.ensureFpsLoop();
    const since = now - WINDOW_MS;
    const lat = this.latency.values();
    let tickSum = 0;
    let paintCount = 0;
    const tickCounts = this.paintTicks.values();
    const tickTimes = this.paintTickTimes.values();
    for (let i = 0; i < tickTimes.length && tickTimes[i]! >= since; i++) {
      tickSum += tickCounts[i]!;
      paintCount++;
    }
    return {
      fps: this.frames.countSince(since),
      ticksPerSec: this.ticks.countSince(since),
      paintsPerSec: this.paints.countSince(since),
      latencyP50Ms: percentile(lat, 50),
      latencyP95Ms: percentile(lat, 95),
      ticksPerPaint: paintCount ? tickSum / paintCount : null,
      lastFlushMs: this.lastFlushMs,
      p95FlushMs: percentile(this.flushes.values(), 95),
      timeToFirstCandleMs: this.firstCandleAt,
      extremesChecked: this.checked,
      extremesMismatched: this.mismatched,
    };
  }

  /** True while the HUD is reading the numbers; the per-tick extreme checks only run then. */
  isActive(now: number): boolean {
    return now - this.lastPolled < 3000;
  }

  /** Clears rates and latency samples (e.g. on a series switch) but keeps time to first candle. */
  resetWindow() {
    this.latency = new Ring(LATENCY_SAMPLES);
    this.paintTicks = new Ring(512);
    this.paintTickTimes = new Ring(512);
    this.awaiting = [];
    this.extremes.clear();
    this.checked = 0;
    this.mismatched = 0;
  }

  /** FPS needs a frame loop; it runs only while someone is reading the numbers. */
  private ensureFpsLoop() {
    if (this.fpsFrame || typeof requestAnimationFrame === 'undefined') return;
    const loop = (t: number) => {
      this.frames.push(t);
      if (performance.now() - this.lastPolled > 3000) {
        this.fpsFrame = 0;
        return;
      }
      this.fpsFrame = requestAnimationFrame(loop);
    };
    this.fpsFrame = requestAnimationFrame(loop);
  }

  dispose() {
    if (this.fpsFrame) cancelAnimationFrame(this.fpsFrame);
    this.fpsFrame = 0;
  }
}
