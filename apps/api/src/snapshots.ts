import type { Bar, Snapshot, SnapshotCaptureRequest } from '@trace/contracts';
import { contentHashInput, ENGINE_VERSION } from '@trace/engine';
import type { StoredWriteBudget } from './auth.ts';
import type { Db, StorageGuard } from './db.ts';
import { ApiError, notFound } from './errors.ts';
import { newId, nowIso, sha256Hex } from './ids.ts';
import type { InvestigationService } from './investigations.ts';
import type { MarketRegistry } from './market/registry.ts';

export const MAX_SNAPSHOT_BARS = 5000;
/** Each snapshot stores up to ~1.7 MB (5,000 bars), so one free session is bounded to a few hundred MB. */
export const MAX_SNAPSHOTS_PER_SESSION = 300;

/** Budget key of a stored write: the caller's address when known, else the owner session (e.g. agent tool calls). */
export function writeKey(owner: string, address: string | undefined): string {
  return address ? `ip:${address}` : `session:${owner}`;
}

export interface FrozenSnapshot {
  snapshot: Snapshot;
  bars: readonly Bar[];
  index: Map<string, number>;
}

export class SnapshotService {
  private cache = new Map<string, FrozenSnapshot>();

  constructor(
    private readonly db: Db,
    private readonly market: MarketRegistry,
    private readonly investigations: InvestigationService,
    private readonly opts: {
      storage?: StorageGuard;
      maxPerSession?: number;
      /** Per-address ceilings on new stored rows and bytes (charged only when a snapshot is actually stored). */
      writes?: StoredWriteBudget;
    } = {},
  ) {}

  /**
   * Atomic capture: validates view and data revisions, then freezes a copy of the exact retained revision
   * (no await between the checks and the copy). Warm-up bars are included through the context ranges.
   * `address` is the caller's network address for the per-address write budget; without one the owner session is
   * charged instead.
   */
  capture(owner: string, investigationId: string, req: SnapshotCaptureRequest, address?: string): { snapshot: Snapshot; capturedNewerRevision: boolean } {
    const inv = this.investigations.get(owner, investigationId);
    if (inv.viewRevision !== req.expectedViewRevision) {
      throw new ApiError('STALE_VIEW_REVISION', 'The investigation changed. Reload its current state before capturing.', {
        currentViewRevision: inv.viewRevision,
        details: [{ field: 'expectedViewRevision', reason: `Expected ${req.expectedViewRevision}; current revision is ${inv.viewRevision}.` }],
      });
    }
    if (inv.view.seriesKey !== req.seriesKey) {
      throw new ApiError('UNSUPPORTED_OPERATION', 'The requested series is not the investigation’s series.', { details: [{ field: 'seriesKey', reason: 'Series mismatch.' }] });
    }
    // Stress-test ticks only measure the pipeline: they never become evidence, snapshots or agent input.
    if (!this.market.isCapturable(req.seriesKey)) {
      throw new ApiError('UNSUPPORTED_OPERATION', "Stress-test data can't be captured.", { details: [{ field: 'seriesKey', reason: 'Synthetic stress-test series.' }] });
    }
    const buffer = this.market.get(req.seriesKey);
    if (!buffer) throw notFound('Series');

    let bars = buffer.atRevision(req.requestedDataRevision);
    let dataRevision = req.requestedDataRevision;
    let capturedNewerRevision = false;
    if (!bars) {
      if (!req.allowNewerRevision) {
        throw new ApiError('STALE_DATA_REVISION', 'That data revision is no longer retained. Capture the current revision instead.', {
          retryable: true,
          details: [{ field: 'requestedDataRevision', reason: `Current revision is ${buffer.revision}.` }],
        });
      }
      bars = buffer.current();
      dataRevision = buffer.revision;
      capturedNewerRevision = true;
    }

    const index = new Map(bars.map((b, i) => [b.id, i]));
    const ranges = Object.entries(req.context).filter(([, r]) => r !== null) as Array<[string, { fromBarId: string; toBarId: string }]>;
    if (!req.context.searchRange) {
      throw new ApiError('INVALID_REQUEST', 'A searchRange is required to capture an analysable snapshot.', { details: [{ field: 'context.searchRange', reason: 'Required.' }] });
    }
    let from = Number.POSITIVE_INFINITY;
    let to = Number.NEGATIVE_INFINITY;
    const details: Array<{ field: string; reason: string }> = [];
    for (const [name, r] of ranges) {
      const a = index.get(r.fromBarId);
      const b = index.get(r.toBarId);
      if (a === undefined || b === undefined) details.push({ field: `context.${name}`, reason: 'References a bar that is not in this data revision.' });
      else if (a > b) details.push({ field: `context.${name}`, reason: 'fromBarId is after toBarId.' });
      else {
        from = Math.min(from, a);
        to = Math.max(to, b);
      }
    }
    if (details.length) throw new ApiError('UNSUPPORTED_OPERATION', 'The capture context does not match the data.', { details });

    if (req.cutoffAt !== null) {
      const cutoff = Date.parse(req.cutoffAt);
      for (const [name, r] of ranges) {
        const last = bars[index.get(r.toBarId)!]!;
        if (last.endAt === null || Date.parse(last.endAt) > cutoff) {
          details.push({ field: `context.${name}`, reason: 'Extends past cutoffAt (a bar must end at or before the cutoff).' });
        }
      }
      if (details.length) throw new ApiError('UNSUPPORTED_OPERATION', 'The capture context extends past the cutoff.', { details });
    }

    const count = to - from + 1;
    if (count > MAX_SNAPSHOT_BARS) throw new ApiError('UNSUPPORTED_OPERATION', `A snapshot holds at most ${MAX_SNAPSHOT_BARS} bars including warm-up.`);
    const max = this.opts.maxPerSession ?? MAX_SNAPSHOTS_PER_SESSION;
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM snapshots WHERE owner_session_id = ?').get(owner) as { n: number };
    if (n.n >= max) throw new ApiError('RATE_LIMITED', `Snapshot limit reached for this session (${max} stored). Earlier snapshots stay readable.`, { retryable: false });
    this.opts.storage?.assertWritable('snapshots');
    // An address that has used its write budget is refused before the copy and hash (counts nothing; the exact bytes
    // are charged by take() below, just before the row is written).
    const writer = writeKey(owner, address);
    this.opts.writes?.check('snapshot', writer);

    // Deep copy: the stored payload never points at the live buffer.
    const frozen: Bar[] = JSON.parse(JSON.stringify(bars.slice(from, to + 1)));
    const meta = {
      id: newId('snp'),
      investigationId,
      viewRevision: inv.viewRevision,
      series: { ...buffer.identity },
      dataRevision,
      engineVersion: ENGINE_VERSION,
      capturedAt: nowIso(),
      cutoffAt: req.cutoffAt,
      context: req.context,
      policy: req.policy,
      barCount: frozen.length,
    };
    const contentHash = sha256Hex(contentHashInput(meta, frozen));
    const snapshot: Snapshot = { ...meta, contentHash };
    const payload = JSON.stringify({ snapshot, bars: frozen });
    // Charged only now, when the row is about to be written, so a refused or invalid capture costs nothing.
    this.opts.writes?.take('snapshot', writer, Buffer.byteLength(payload, 'utf8'));
    this.db
      .prepare('INSERT INTO snapshots (id, owner_session_id, investigation_id, view_revision, series_key, data_revision, engine_version, captured_at, cutoff_at, content_hash, payload_json, bar_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(snapshot.id, owner, investigationId, inv.viewRevision, req.seriesKey, dataRevision, ENGINE_VERSION, snapshot.capturedAt, req.cutoffAt, contentHash, payload, frozen.length);
    return { snapshot, capturedNewerRevision };
  }

  /** Loads an owned snapshot. Unknown and foreign IDs are indistinguishable (non-disclosing 404). */
  load(owner: string, id: string): FrozenSnapshot {
    const cached = this.cache.get(`${owner}:${id}`);
    if (cached) return cached;
    const row = this.db.prepare('SELECT payload_json FROM snapshots WHERE id = ? AND owner_session_id = ?').get(id, owner) as { payload_json: string } | undefined;
    if (!row) throw notFound('Snapshot');
    const payload = JSON.parse(row.payload_json) as { snapshot: Snapshot; bars: Bar[] };
    const frozen: FrozenSnapshot = { snapshot: payload.snapshot, bars: Object.freeze(payload.bars), index: new Map(payload.bars.map((b, i) => [b.id, i])) };
    this.cache.set(`${owner}:${id}`, frozen);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value as string);
    return frozen;
  }
}
