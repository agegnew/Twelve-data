import type { Bar, FeedStatusPayload, SeriesIdentity } from '@trace/contracts';

export function barStartSec(bar: Bar): number {
  return Math.floor((bar.time.kind === 'instant' ? Date.parse(bar.time.timestamp) : Date.parse(`${bar.time.date}T00:00:00Z`)) / 1000);
}

export type MarketChange =
  | { kind: 'reset' }
  | { kind: 'prepend'; count: number }
  | { kind: 'update'; ids: string[]; tailOnly: boolean };

/**
 * Canonical browser copy of one series. Lives outside React state: the chart controller subscribes directly and
 * React only reads small derived values. Deltas apply only on the exact base revision; anything else asks for a resync.
 */
export class SeriesStore {
  bars: Bar[] = [];
  private index = new Map<string, number>();
  revision: string | null = null;
  identity: SeriesIdentity | null = null;
  status: FeedStatusPayload | null = null;
  pendingResync = false;
  historyExhausted = false;
  private listeners = new Set<(c: MarketChange) => void>();

  constructor(readonly seriesKey: string) {}

  subscribe(fn: (c: MarketChange) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(c: MarketChange) {
    for (const fn of this.listeners) fn(c);
  }

  indexOf(id: string): number | undefined {
    return this.index.get(id);
  }
  get(id: string): Bar | undefined {
    const i = this.index.get(id);
    return i === undefined ? undefined : this.bars[i];
  }

  private reindex() {
    this.index = new Map(this.bars.map((b, i) => [b.id, i]));
  }

  /** Full rebase from the stream. Older bars loaded through REST that precede the snapshot are kept. */
  applySnapshot(identity: SeriesIdentity, bars: Bar[], revision: string) {
    const firstStart = bars[0] ? barStartSec(bars[0]) : Number.POSITIVE_INFINITY;
    const older = this.bars.filter((b) => barStartSec(b) < firstStart);
    this.bars = [...older, ...bars];
    this.identity = identity;
    this.revision = revision;
    this.pendingResync = false;
    this.reindex();
    this.emit({ kind: 'reset' });
  }

  /** When this browser last applied new prices (a provider may stamp its prices only to the minute). */
  lastUpdateAt = 0;

  /** Returns false when the delta does not chain from our revision; the caller must request a resync. */
  applyDelta(base: string, next: string, upserts: Bar[], removed: string[]): boolean {
    if (this.pendingResync || base !== this.revision) {
      this.pendingResync = true;
      return false;
    }
    if (upserts.length) this.lastUpdateAt = Date.now();
    let structural = removed.length > 0;
    const ids: string[] = [];
    for (const bar of upserts) {
      const at = this.index.get(bar.id);
      if (at !== undefined) this.bars[at] = bar;
      else {
        const last = this.bars[this.bars.length - 1];
        if (last && barStartSec(bar) <= barStartSec(last)) structural = true;
        this.bars.push(bar);
        this.index.set(bar.id, this.bars.length - 1);
      }
      ids.push(bar.id);
    }
    if (removed.length) this.bars = this.bars.filter((b) => !removed.includes(b.id));
    if (structural) {
      this.bars.sort((a, b) => barStartSec(a) - barStartSec(b));
      this.reindex();
    }
    this.revision = next;
    const tailStart = Math.max(0, this.bars.length - 2);
    const tailOnly = !structural && ids.every((id) => (this.index.get(id) ?? -1) >= tailStart);
    this.emit(structural ? { kind: 'reset' } : { kind: 'update', ids, tailOnly });
    return true;
  }

  /** Older history from REST, prepended without changing the stream revision. */
  prepend(older: Bar[]) {
    const firstStart = this.bars[0] ? barStartSec(this.bars[0]) : Number.POSITIVE_INFINITY;
    const add = older.filter((b) => barStartSec(b) < firstStart && !this.index.has(b.id));
    if (!add.length) return 0;
    this.bars = [...add, ...this.bars];
    this.reindex();
    this.emit({ kind: 'prepend', count: add.length });
    return add.length;
  }

  setStatus(s: FeedStatusPayload) {
    this.status = s;
  }
}
