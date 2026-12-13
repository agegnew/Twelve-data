// The candle store and its update rules. Every incoming event is classified exactly once:
//
//   append     newer than the last bar                       → pushed (a jump of more than one interval is a gap)
//   update     same time as an existing bar, different values → replaced (the forming bar, or a correction if closed)
//   insert     older than the last bar, no bar at that time   → inserted in order (fills a gap)
//   duplicate  identical to what is stored                    → ignored
//   rejected   malformed (NaN, high < low, …)                 → ignored, counted
//
// Ticks (single trades) are aggregated into the bucket that contains them. A tick older than the newest tick already
// applied to its bucket may widen high/low but never moves the close: late events cannot rewrite what came after.
// Bars are copied on the way in, so a host mutating its own objects never changes the chart behind its back.
import { bucketStart } from './interval.ts';
import { type Bar, type DataQuality, emptyQuality, type Tick, type UpdateResult } from './types.ts';

export interface SeriesOptions {
  intervalMs: number;
  /** Oldest bars are dropped beyond this many (memory stays bounded on long sessions). */
  capacity?: number;
  /** True for markets that never close (crypto): every missing interval is a gap. False: gaps longer than
   *  `sessionBreakMs` are treated as market closures, shorter ones as missing data. */
  continuous?: boolean;
  sessionBreakMs?: number;
  now?: () => number;
}

const RECENT_TICKS = 64;

function validBar(b: Bar): boolean {
  return (
    Number.isFinite(b.time) &&
    Number.isFinite(b.open) &&
    Number.isFinite(b.high) &&
    Number.isFinite(b.low) &&
    Number.isFinite(b.close) &&
    b.high >= b.low &&
    b.high >= Math.max(b.open, b.close) &&
    b.low <= Math.min(b.open, b.close) &&
    (b.volume === undefined || (Number.isFinite(b.volume) && b.volume >= 0))
  );
}

const copy = (b: Bar): Bar => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, ...(b.volume !== undefined && b.volume !== null ? { volume: b.volume } : {}) });
const same = (a: Bar, b: Bar) => a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && (a.volume ?? null) === (b.volume ?? null);

export class BarSeries {
  readonly intervalMs: number;
  readonly continuous: boolean;
  readonly sessionBreakMs: number;
  readonly capacity: number;
  /** Rises on every change; renderers and caches compare it instead of diffing arrays. */
  revision = 0;
  readonly quality: DataQuality = emptyQuality();

  private data: Bar[] = [];
  /** Newest tick time applied as the close of each recent bucket (only the last few buckets are kept). */
  private closeTickAt = new Map<number, number>();
  private recentTicks: string[] = [];
  private readonly now: () => number;

  constructor(opts: SeriesOptions) {
    this.intervalMs = opts.intervalMs;
    this.continuous = opts.continuous ?? true;
    this.sessionBreakMs = opts.sessionBreakMs ?? Math.max(90 * 60_000, opts.intervalMs * 3);
    this.capacity = Math.max(10, opts.capacity ?? 50_000);
    this.now = opts.now ?? Date.now;
  }

  get bars(): readonly Bar[] {
    return this.data;
  }
  get length(): number {
    return this.data.length;
  }
  last(): Bar | undefined {
    return this.data[this.data.length - 1];
  }
  first(): Bar | undefined {
    return this.data[0];
  }

  /** Replaces everything. Input may be unsorted and contain duplicates; returns what was kept and dropped. */
  setHistory(input: readonly Bar[]): { accepted: number; duplicates: number; rejected: number } {
    const valid: Bar[] = [];
    let rejected = 0;
    for (const b of input) {
      if (b && validBar(b)) valid.push(copy(b));
      else rejected++;
    }
    valid.sort((a, b) => a.time - b.time);
    const out: Bar[] = [];
    let duplicates = 0;
    for (const b of valid) {
      const prev = out[out.length - 1];
      if (prev && prev.time === b.time) {
        out[out.length - 1] = b; // the later copy wins, like a provider correction
        duplicates++;
      } else out.push(b);
    }
    this.data = out.length > this.capacity ? out.slice(out.length - this.capacity) : out;
    this.closeTickAt.clear();
    this.recentTicks = [];
    Object.assign(this.quality, emptyQuality(), { duplicates, rejected });
    this.recount();
    this.revision++;
    return { accepted: this.data.length, duplicates, rejected };
  }

  /** Applies one full bar (a provider candle update). */
  upsert(input: Bar): UpdateResult {
    if (!input || !validBar(input)) {
      this.quality.rejected++;
      return { kind: 'rejected', index: -1, reason: 'invalid' };
    }
    const b = copy(input);
    const n = this.data.length;
    const last = this.data[n - 1];
    if (!last || b.time > last.time) {
      this.data.push(b);
      if (last) this.countGap(last.time, b.time, +1);
      this.trim();
      return this.touched('append', this.data.length - 1);
    }
    const i = this.lowerBound(b.time);
    const at = this.data[i];
    if (at && at.time === b.time) {
      if (same(at, b)) {
        this.quality.duplicates++;
        return { kind: 'duplicate', index: i };
      }
      this.data[i] = b;
      if (i < n - 1) {
        this.quality.corrections++;
        this.quality.outOfOrder++;
      }
      return this.touched('update', i);
    }
    // Older than the newest bar and not stored yet: insert in order. It shrinks (or splits) the gap it lands in.
    const prev = this.data[i - 1];
    const next = this.data[i];
    if (prev && next) this.countGap(prev.time, next.time, -1);
    this.data.splice(i, 0, b);
    if (prev) this.countGap(prev.time, b.time, +1);
    if (next) this.countGap(b.time, next.time, +1);
    this.quality.outOfOrder++;
    this.trim();
    return this.touched('insert', this.indexOf(b.time));
  }

  /** Aggregates one trade into its bucket. */
  applyTick(t: Tick): UpdateResult {
    if (!t || !Number.isFinite(t.time) || !Number.isFinite(t.price) || (t.volume !== undefined && !(Number.isFinite(t.volume) && t.volume >= 0))) {
      this.quality.rejected++;
      return { kind: 'rejected', index: -1, reason: 'invalid' };
    }
    const key = `${t.time}|${t.price}|${t.volume ?? ''}`;
    if (this.recentTicks.includes(key)) {
      this.quality.duplicates++;
      return { kind: 'duplicate', index: this.indexOf(this.bucketFor(t.time)) };
    }
    this.recentTicks.push(key);
    if (this.recentTicks.length > RECENT_TICKS) this.recentTicks.shift();

    const bucket = this.bucketFor(t.time);
    const i = this.indexOf(bucket);
    if (i < 0) {
      const r = this.upsert({ time: bucket, open: t.price, high: t.price, low: t.price, close: t.price, ...(t.volume !== undefined ? { volume: t.volume } : {}) });
      this.closeTickAt.set(bucket, t.time);
      this.pruneTickTimes();
      return r;
    }
    const cur = this.data[i]!;
    const lastAt = this.closeTickAt.get(bucket);
    const late = lastAt !== undefined && t.time < lastAt;
    const next: Bar = {
      time: cur.time,
      open: cur.open,
      high: Math.max(cur.high, t.price),
      low: Math.min(cur.low, t.price),
      close: late ? cur.close : t.price,
      ...(t.volume !== undefined || cur.volume !== undefined ? { volume: (cur.volume ?? 0) + (t.volume ?? 0) } : {}),
    };
    if (!late) this.closeTickAt.set(bucket, t.time);
    if (late || i < this.data.length - 1) this.quality.outOfOrder++;
    if (same(cur, next)) {
      this.quality.lastUpdateAt = this.now();
      return { kind: 'update', index: i };
    }
    this.data[i] = next;
    return this.touched('update', i);
  }

  /** Applies many bars at once (a reconnect backfill): duplicates collapse, gaps fill, corrections replace. */
  merge(bars: readonly Bar[]): Record<UpdateResult['kind'], number> {
    const out = { append: 0, update: 0, insert: 0, duplicate: 0, rejected: 0 };
    const sorted = [...bars].sort((a, b) => a.time - b.time);
    for (const b of sorted) out[this.upsert(b).kind]++;
    return out;
  }

  /** Bucket open time for a trade at `time`, aligned to the stored bars' phase (09:30 hourly bars stay 09:30). */
  bucketFor(time: number): number {
    const ref = this.data[this.data.length - 1];
    const phase = ref ? ((ref.time % this.intervalMs) + this.intervalMs) % this.intervalMs : 0;
    return bucketStart(time, this.intervalMs, this.intervalMs >= 86_400_000 ? 0 : phase);
  }

  /** First index whose time is >= t. */
  lowerBound(t: number): number {
    let lo = 0;
    let hi = this.data.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.data[mid]!.time < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  indexOf(t: number): number {
    const i = this.lowerBound(t);
    return this.data[i]?.time === t ? i : -1;
  }

  /** Missing intervals between bar i-1 and bar i (0 when adjacent or across a market closure). */
  missingBefore(i: number): number {
    const a = this.data[i - 1];
    const b = this.data[i];
    return a && b ? this.missingBetween(a.time, b.time) : 0;
  }

  missingBetween(t0: number, t1: number): number {
    const span = t1 - t0;
    if (span <= this.intervalMs) return 0;
    if (!this.continuous && span >= this.sessionBreakMs) return 0;
    return Math.max(0, Math.round(span / this.intervalMs) - 1);
  }

  /** True when the hole between two bars is a market closure rather than missing data. */
  isSessionBreak(t0: number, t1: number): boolean {
    return !this.continuous && t1 - t0 >= this.sessionBreakMs;
  }

  private countGap(t0: number, t1: number, sign: 1 | -1) {
    const m = this.missingBetween(t0, t1);
    if (!m) return;
    this.quality.missingIntervals += sign * m;
    this.quality.gaps += sign;
  }

  private recount() {
    let missing = 0;
    let gaps = 0;
    for (let i = 1; i < this.data.length; i++) {
      const m = this.missingBefore(i);
      if (m) {
        missing += m;
        gaps++;
      }
    }
    this.quality.missingIntervals = missing;
    this.quality.gaps = gaps;
    this.quality.bars = this.data.length;
  }

  private trim() {
    if (this.data.length <= this.capacity) return;
    this.data.splice(0, this.data.length - this.capacity);
    this.recount();
  }

  private pruneTickTimes() {
    if (this.closeTickAt.size <= 8) return;
    const keep = [...this.closeTickAt.keys()].sort((a, b) => b - a).slice(0, 8);
    for (const k of [...this.closeTickAt.keys()]) if (!keep.includes(k)) this.closeTickAt.delete(k);
  }

  private touched(kind: UpdateResult['kind'], index: number): UpdateResult {
    this.quality.bars = this.data.length;
    this.quality.lastUpdateAt = this.now();
    this.revision++;
    return { kind, index };
  }
}
