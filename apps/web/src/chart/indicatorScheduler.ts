// Worker-side bookkeeping for chart indicators: which closes are current, which values are stale, and which piece of
// work to do next. Kept free of worker globals so it runs the same way in tests.
import { computeRange, isWindowed, type ComputeSpec, type SeriesValues } from './indicatorCompute.ts';

export type IndicatorJob =
  /** All closes of a new epoch. `prepended` > 0 means the old closes are now at [prepended, …) unchanged. */
  | { type: 'reset'; epoch: number; closes: string[]; prepended?: number }
  /** Replaces closes[from…] within the current epoch (a forming bar moved or new bars were appended). */
  | { type: 'tail'; epoch: number; from: number; closes: string[] }
  | { type: 'specs'; specs: ComputeSpec[] };

export interface IndicatorResult {
  type: 'values';
  epoch: number;
  key: string;
  from: number;
  data: SeriesValues;
  /** Engine time for this piece of work, for the speed HUD. */
  ms: number;
  /** Bars the engine processed for this piece. */
  bars: number;
}

interface KeyState {
  spec: ComputeSpec;
  /** [0, prefixTo) is stale: a reset, a prepend or a new indicator. Windowed ones are filled in chunks from the end. */
  prefixTo: number;
  /** [tailFrom, length) is stale: live updates. */
  tailFrom: number;
  /** When the last full engine pass of a recursive indicator ended, and how long it took. */
  lastPassAt: number;
  lastPassMs: number;
}

/**
 * Windowed full passes are split so new messages (and cheap tails) are not stuck behind a long pass. Bollinger needs a
 * square root per bar, so its chunks are smaller. Sized from the 5,000-bar benchmark in indicatorCompute.test.ts.
 */
export const chunkFor = (spec: ComputeSpec) => (spec.kind === 'bbands' ? 120 : 1000);

/**
 * EMA and RSI can only be recomputed by a full engine pass (the engine exposes no incremental state), which costs
 * hundreds of ms at 5,000 bars. Live tails for them are spaced so the worker spends at most about a third of its time
 * on them; their first pass after a reset or a new indicator is never delayed.
 */
export const adaptiveRecursiveGap = (lastPassMs: number) => Math.max(500, 2 * lastPassMs);

export class IndicatorScheduler {
  private closes: string[] = [];
  private epoch = -1;
  private keys = new Map<string, KeyState>();
  /** Which key gets the next heavier piece of work. */
  private turn = 0;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly recursiveGap: (lastPassMs: number) => number = adaptiveRecursiveGap,
  ) {}

  accept(job: IndicatorJob) {
    if (job.type === 'reset') {
      const p = job.prepended ?? 0;
      const shiftable = p > 0 && this.epoch >= 0 && job.closes.length === this.closes.length + p;
      this.closes = job.closes;
      this.epoch = job.epoch;
      for (const ks of this.keys.values()) {
        if (shiftable && isWindowed(ks.spec)) {
          // Only the new bars and the first window that now reaches into them can change.
          ks.prefixTo = Math.min(this.closes.length, Math.max(ks.prefixTo + p, p + ks.spec.period - 1));
          ks.tailFrom = ks.tailFrom === Infinity ? Infinity : ks.tailFrom + p;
        } else {
          ks.prefixTo = this.closes.length;
          ks.tailFrom = Infinity;
        }
      }
      return;
    }
    if (job.type === 'tail') {
      if (job.epoch !== this.epoch || job.from > this.closes.length) return; // a reset is on its way
      this.closes.length = job.from;
      for (const c of job.closes) this.closes.push(c);
      for (const ks of this.keys.values()) {
        ks.tailFrom = Math.min(ks.tailFrom, job.from);
        ks.prefixTo = Math.min(ks.prefixTo, this.closes.length);
      }
      return;
    }
    const wanted = new Map(job.specs.map((s) => [s.key, s]));
    for (const key of [...this.keys.keys()]) if (!wanted.has(key)) this.keys.delete(key);
    for (const [key, spec] of wanted) {
      if (!this.keys.has(key)) this.keys.set(key, { spec, prefixTo: this.closes.length, tailFrom: Infinity, lastPassAt: -Infinity, lastPassMs: 0 });
    }
  }

  /** Milliseconds until the next piece of work is due: 0 = now, null = nothing to do. */
  nextDueIn(): number | null {
    const len = this.closes.length;
    let due: number | null = null;
    for (const ks of this.keys.values()) {
      if (ks.prefixTo > 0 && len > 0) return 0;
      if (ks.tailFrom < len) {
        const wait = isWindowed(ks.spec) ? 0 : this.recursiveWait(ks);
        if (wait === 0) return 0;
        due = due === null ? wait : Math.min(due, wait);
      }
    }
    return due;
  }

  private recursiveWait(ks: KeyState): number {
    return Math.max(0, ks.lastPassAt + this.recursiveGap(ks.lastPassMs) - this.now());
  }

  /**
   * Does one bounded round of work and returns its results (empty when everything is current): every due windowed
   * tail (what a live tick changes, and cheap), then at most one heavier piece, a recursive pass or a chunk of windowed
   * history. Keys take turns for the heavier piece, so a steady stream of ticks cannot starve any indicator.
   */
  step(): IndicatorResult[] {
    const len = this.closes.length;
    if (len === 0) {
      for (const ks of this.keys.values()) {
        ks.prefixTo = 0;
        ks.tailFrom = Infinity;
      }
      return [];
    }
    const out: IndicatorResult[] = [];
    for (const ks of this.keys.values()) {
      if (isWindowed(ks.spec) && ks.tailFrom < len) {
        const from = ks.tailFrom;
        ks.tailFrom = Infinity;
        if (ks.prefixTo > from) ks.prefixTo = from;
        out.push(this.run(ks, from, len));
      }
    }
    const list = [...this.keys.values()];
    for (let n = 0; n < list.length; n++) {
      const i = (this.turn + n) % list.length;
      const piece = this.heavyPiece(list[i]!, len);
      if (piece) {
        this.turn = i + 1;
        out.push(piece);
        break;
      }
    }
    return out;
  }

  private heavyPiece(ks: KeyState, len: number): IndicatorResult | null {
    if (!isWindowed(ks.spec)) {
      if (ks.prefixTo === 0 && !(ks.tailFrom < len && this.recursiveWait(ks) === 0)) return null;
      const from = ks.prefixTo > 0 ? 0 : ks.tailFrom;
      ks.prefixTo = 0;
      ks.tailFrom = Infinity;
      const r = this.run(ks, from, len);
      ks.lastPassAt = this.now();
      ks.lastPassMs = r.ms;
      return r;
    }
    if (ks.prefixTo === 0) return null;
    const to = ks.prefixTo;
    const from = Math.max(0, to - chunkFor(ks.spec));
    ks.prefixTo = from;
    return this.run(ks, from, to);
  }

  private run(ks: KeyState, from: number, to: number): IndicatorResult {
    const t0 = this.now();
    const data = computeRange(ks.spec, this.closes, from, to);
    const bars = isWindowed(ks.spec) ? to - Math.max(0, from - ks.spec.period + 1) : this.closes.length;
    return { type: 'values', epoch: this.epoch, key: ks.spec.key, from, data, ms: this.now() - t0, bars };
  }
}
