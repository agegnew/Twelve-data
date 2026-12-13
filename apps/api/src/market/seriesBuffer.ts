import { randomBytes } from 'node:crypto';
import type { Bar, FeedStatusPayload, SeriesIdentity } from '@trace/contracts';

export type DeltaReason = 'live' | 'correction' | 'reconciliation' | 'backfill';

export interface SeriesDelta {
  seriesKey: string;
  baseRevision: string;
  nextRevision: string;
  upserts: Bar[];
  removedBarIds: string[];
  reason: DeltaReason;
  /** Exchange event time (ms since epoch) of the newest trade folded in, when the source reports one. */
  sourceTimeMs?: number;
}

export type SeriesEvent =
  | { type: 'delta'; delta: SeriesDelta }
  | { type: 'rebase'; seriesKey: string; revision: string }
  | { type: 'status'; seriesKey: string; status: FeedStatusPayload };

export function barStartMs(bar: Bar): number {
  return bar.time.kind === 'instant' ? Date.parse(bar.time.timestamp) : Date.parse(`${bar.time.date}T00:00:00Z`);
}

/**
 * Bounded, versioned in-memory buffer for one series. Bars are immutable objects: every change builds a new
 * array and a new opaque dataRevision, so a retained revision is a true frozen view that a snapshot can capture
 * exactly. Old revisions are retained for a bounded number of changes.
 */
export class SeriesBuffer {
  private bars: readonly Bar[] = Object.freeze([]);
  private index = new Map<string, number>();
  private counter = 0;
  private readonly epoch = randomBytes(3).toString('hex');
  private revisionId: string;
  private readonly retained = new Map<string, readonly Bar[]>();
  private readonly listeners = new Set<(e: SeriesEvent) => void>();
  private subscriberHook: ((count: number) => void) | null = null;
  status: FeedStatusPayload;

  constructor(
    readonly identity: SeriesIdentity,
    readonly maxBars = 5000,
    readonly retainRevisions = 240,
  ) {
    this.revisionId = this.nextRevisionId();
    this.retain(this.revisionId, this.bars);
    this.status = { transport: 'connecting', source: identity.provider, lastObservationAt: null, detail: null };
  }

  get seriesKey(): string {
    return this.identity.seriesKey;
  }
  get revision(): string {
    return this.revisionId;
  }
  current(): readonly Bar[] {
    return this.bars;
  }
  size(): number {
    return this.bars.length;
  }
  /** Frozen bars of an exact retained revision, or undefined once it has aged out. */
  atRevision(revision: string): readonly Bar[] | undefined {
    return this.retained.get(revision);
  }
  indexOf(barId: string): number | undefined {
    return this.index.get(barId);
  }
  barById(barId: string): Bar | undefined {
    const i = this.index.get(barId);
    return i === undefined ? undefined : this.bars[i];
  }
  last(): Bar | undefined {
    return this.bars[this.bars.length - 1];
  }
  first(): Bar | undefined {
    return this.bars[0];
  }

  subscribe(fn: (e: SeriesEvent) => void): () => void {
    this.listeners.add(fn);
    this.subscriberHook?.(this.listeners.size);
    return () => {
      if (this.listeners.delete(fn)) this.subscriberHook?.(this.listeners.size);
    };
  }

  /** Number of live consumers (stream connections). The registry uses it to start and stop upstream work. */
  subscriberCount(): number {
    return this.listeners.size;
  }

  /** One owner (the market registry) is told whenever the consumer count changes. */
  setSubscriberHook(fn: ((count: number) => void) | null): void {
    this.subscriberHook = fn;
  }

  setStatus(patch: Partial<FeedStatusPayload>): void {
    const next = { ...this.status, ...patch };
    const changed = next.transport !== this.status.transport || next.detail !== this.status.detail || next.lastObservationAt !== this.status.lastObservationAt || next.source !== this.status.source;
    this.status = next;
    if (changed) this.emit({ type: 'status', seriesKey: this.seriesKey, status: next });
  }

  /** Replaces the whole buffer (bootstrap or full resync). Consumers must rebase. */
  replaceAll(bars: Bar[]): void {
    const sorted = dedupeSorted(bars).slice(-this.maxBars).map((b) => (Object.isFrozen(b) ? b : Object.freeze(b)));
    this.commit(sorted, true);
    this.emit({ type: 'rebase', seriesKey: this.seriesKey, revision: this.revisionId });
  }

  /**
   * Atomically upserts bars by identity (insert in time order or replace) and emits one delta.
   * Returns null when nothing changed. Eviction of the oldest bars beyond maxBars is retention, not a data change,
   * so it is not reported as a removal.
   */
  upsert(bars: Bar[], reason: DeltaReason, sourceTimeMs?: number): SeriesDelta | null {
    const changed: Bar[] = [];
    let arr = this.bars.slice();
    let needsSort = false;
    for (const bar of bars) {
      const at = this.index.get(bar.id);
      if (at !== undefined) {
        if (sameBar(arr[at]!, bar)) continue;
        arr[at] = Object.freeze(bar);
      } else {
        const last = arr[arr.length - 1];
        if (last && barStartMs(bar) < barStartMs(last)) needsSort = true;
        arr.push(Object.freeze(bar));
        this.index.set(bar.id, arr.length - 1);
      }
      changed.push(bar);
    }
    if (changed.length === 0) return null;
    let reindex = needsSort;
    if (needsSort) arr = dedupeSorted(arr);
    if (arr.length > this.maxBars) {
      arr = arr.slice(arr.length - this.maxBars);
      reindex = true;
    }
    const base = this.revisionId;
    // Pure replacements and in-order appends keep every position, so the incrementally updated index stays valid.
    this.commit(arr, reindex);
    const delta: SeriesDelta = { seriesKey: this.seriesKey, baseRevision: base, nextRevision: this.revisionId, upserts: changed, removedBarIds: [], reason, ...(sourceTimeMs !== undefined ? { sourceTimeMs } : {}) };
    this.emit({ type: 'delta', delta });
    return delta;
  }

  /**
   * Inserts provider history strictly older than the oldest retained bar (deep-history paging). Those bars sit below
   * the stream window: clients fetch them with GET /api/v1/series, so the chained 'backfill' delta carries no upserts
   * and only advances the revision. Returns how many bars were added.
   */
  prependOlder(bars: Bar[]): number {
    const first = this.bars[0];
    const firstStart = first ? barStartMs(first) : Number.POSITIVE_INFINITY;
    const room = this.maxBars - this.bars.length;
    if (room <= 0) return 0;
    const older = dedupeSorted(bars.filter((b) => barStartMs(b) < firstStart && !this.index.has(b.id))).slice(-room);
    if (older.length === 0) return 0;
    const base = this.revisionId;
    this.commit([...older.map((b) => Object.freeze(b)), ...this.bars], true);
    this.emit({ type: 'delta', delta: { seriesKey: this.seriesKey, baseRevision: base, nextRevision: this.revisionId, upserts: [], removedBarIds: [], reason: 'backfill' } });
    return older.length;
  }

  private commit(arr: Bar[], reindex: boolean): void {
    this.bars = Object.freeze(arr);
    if (reindex) this.index = new Map(this.bars.map((b, i) => [b.id, i]));
    this.revisionId = this.nextRevisionId();
    this.retain(this.revisionId, this.bars);
  }

  private retain(rev: string, bars: readonly Bar[]): void {
    this.retained.set(rev, bars);
    while (this.retained.size > this.retainRevisions) {
      const oldest = this.retained.keys().next().value as string;
      this.retained.delete(oldest);
    }
  }

  private nextRevisionId(): string {
    this.counter += 1;
    return `drv_${this.epoch}_${this.counter}`;
  }

  private emit(e: SeriesEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        // A failing consumer must not break ingestion for others.
      }
    }
  }
}

function sameBar(a: Bar, b: Bar): boolean {
  return (
    a.open === b.open &&
    a.high === b.high &&
    a.low === b.low &&
    a.close === b.close &&
    a.volume === b.volume &&
    a.endAt === b.endAt &&
    a.origin === b.origin &&
    a.quality.phase === b.quality.phase &&
    a.quality.observedCoverage === b.quality.observedCoverage &&
    a.quality.reconciliation === b.quality.reconciliation &&
    a.quality.reasons.join(',') === b.quality.reasons.join(',')
  );
}

/** Sorts ascending by opening time; for duplicate identities the later entry wins. */
function dedupeSorted(bars: readonly Bar[]): Bar[] {
  const byId = new Map<string, Bar>();
  for (const b of bars) byId.set(b.id, b);
  return [...byId.values()].sort((a, b) => barStartMs(a) - barStartMs(b));
}
