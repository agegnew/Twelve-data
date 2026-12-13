import type { Investigation, ViewDocument } from '@trace/contracts';
import type { Db } from './db.ts';
import { ApiError, notFound } from './errors.ts';
import { newId, nowIso } from './ids.ts';
import type { MarketRegistry } from './market/registry.ts';

interface Row {
  id: string;
  title: string;
  view_revision: number;
  document_json: string;
  created_at: string;
  updated_at: string;
}

const MAX_INVESTIGATIONS_PER_SESSION = 200;

export class InvestigationService {
  constructor(
    private readonly db: Db,
    private readonly market: MarketRegistry,
  ) {}

  private toModel(r: Row): Investigation {
    return { id: r.id, title: r.title, viewRevision: r.view_revision, view: JSON.parse(r.document_json), createdAt: r.created_at, updatedAt: r.updated_at };
  }

  /** Semantic validation beyond the schema: references must exist and be owned; unbuilt modes are refused. */
  private validateView(owner: string, view: ViewDocument): void {
    // Curated series are created lazily, so a view may name one that is not loaded yet.
    if (view.seriesKey !== null && !this.market.knows(view.seriesKey)) {
      throw new ApiError('UNSUPPORTED_OPERATION', 'Unknown or unavailable series.', { details: [{ field: 'view.seriesKey', reason: 'Not an entitled series.' }] });
    }
    if (view.dataMode === 'replay' || view.viewMode !== 'chart') {
      throw new ApiError('FEATURE_NOT_ENABLED', 'Replay, comparison and briefing modes are not enabled yet.');
    }
    if (view.dataMode === 'scenario' && (view.snapshotId === null || view.scenarioEvaluationId === null)) {
      throw new ApiError('INVALID_REQUEST', 'Scenario mode needs a baseline snapshotId and a scenarioEvaluationId.', {
        details: [{ field: 'view.scenarioEvaluationId', reason: 'Required when dataMode is scenario.' }],
      });
    }
    if (view.dataMode !== 'scenario' && view.scenarioEvaluationId !== null) {
      throw new ApiError('INVALID_REQUEST', 'scenarioEvaluationId is only allowed in scenario mode.', {
        details: [{ field: 'view.scenarioEvaluationId', reason: 'Must be null unless dataMode is scenario.' }],
      });
    }
    if (view.dataMode === 'snapshot' && view.snapshotId === null) {
      throw new ApiError('INVALID_REQUEST', 'Snapshot mode needs a snapshotId.', { details: [{ field: 'view.snapshotId', reason: 'Required when dataMode is snapshot.' }] });
    }
    if (view.snapshotId !== null) {
      const ok = this.db.prepare('SELECT series_key FROM snapshots WHERE id = ? AND owner_session_id = ?').get(view.snapshotId, owner) as { series_key: string } | undefined;
      if (!ok) throw notFound('Snapshot');
      if (view.seriesKey !== null && ok.series_key !== view.seriesKey) {
        throw new ApiError('UNSUPPORTED_OPERATION', 'The snapshot belongs to a different series.', { details: [{ field: 'view.snapshotId', reason: 'Series mismatch.' }] });
      }
    }
    if (view.scenarioEvaluationId !== null) {
      // A saved scenario references an immutable next_close evaluation on the view's own baseline snapshot (ADR-19).
      const ev = this.db
        .prepare('SELECT operation, primary_snapshot_id FROM evaluations WHERE id = ? AND owner_session_id = ?')
        .get(view.scenarioEvaluationId, owner) as { operation: string; primary_snapshot_id: string } | undefined;
      if (!ev) throw notFound('Evaluation');
      if (ev.operation !== 'next_close' || ev.primary_snapshot_id !== view.snapshotId) {
        throw new ApiError('UNSUPPORTED_OPERATION', 'The scenario must be a next-close evaluation of the view snapshot.', {
          details: [{ field: 'view.scenarioEvaluationId', reason: 'Not a next_close evaluation of view.snapshotId.' }],
        });
      }
    }
    if (view.selectedEvidenceIds.length) {
      const placeholders = view.selectedEvidenceIds.map(() => '?').join(',');
      const n = this.db.prepare(`SELECT COUNT(*) AS n FROM evidence WHERE owner_session_id = ? AND id IN (${placeholders})`).get(owner, ...view.selectedEvidenceIds) as { n: number };
      if (n.n !== new Set(view.selectedEvidenceIds).size) throw notFound('Evidence');
    }
  }

  create(owner: string, title: string, view: ViewDocument): Investigation {
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM investigations WHERE owner_session_id = ?').get(owner) as { n: number };
    if (count.n >= MAX_INVESTIGATIONS_PER_SESSION) throw new ApiError('RATE_LIMITED', 'Investigation limit reached for this session.');
    this.validateView(owner, view);
    const id = newId('inv');
    const now = nowIso();
    const doc = JSON.stringify(view);
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO investigations (id, owner_session_id, title, view_revision, document_json, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run(id, owner, title, doc, now, now);
      this.db.prepare('INSERT INTO investigation_versions (investigation_id, owner_session_id, view_revision, document_json, created_at, change_reason) VALUES (?, ?, 0, ?, ?, ?)').run(id, owner, doc, now, 'create');
    })();
    return this.get(owner, id);
  }

  get(owner: string, id: string): Investigation {
    const r = this.db.prepare('SELECT * FROM investigations WHERE id = ? AND owner_session_id = ?').get(id, owner) as Row | undefined;
    if (!r) throw notFound('Investigation');
    return this.toModel(r);
  }

  /**
   * Optimistic replacement: one short transaction checks ownership and expectedViewRevision, advances the head
   * by exactly one and appends the matching immutable version. A stale revision is a 409, never a merge.
   */
  update(owner: string, id: string, expected: number, view: ViewDocument, title?: string): Investigation {
    this.validateView(owner, view);
    const now = nowIso();
    const doc = JSON.stringify(view);
    this.db.transaction(() => {
      const res = this.db
        .prepare('UPDATE investigations SET view_revision = view_revision + 1, document_json = ?, title = COALESCE(?, title), updated_at = ? WHERE id = ? AND owner_session_id = ? AND view_revision = ?')
        .run(doc, title ?? null, now, id, owner, expected);
      if (res.changes === 0) {
        const cur = this.db.prepare('SELECT view_revision FROM investigations WHERE id = ? AND owner_session_id = ?').get(id, owner) as { view_revision: number } | undefined;
        if (!cur) throw notFound('Investigation');
        throw new ApiError('STALE_VIEW_REVISION', 'The investigation changed. Reload its current state before applying this edit.', {
          currentViewRevision: cur.view_revision,
          details: [{ field: 'expectedViewRevision', reason: `Expected ${expected}; current revision is ${cur.view_revision}.` }],
        });
      }
      this.db.prepare('INSERT INTO investigation_versions (investigation_id, owner_session_id, view_revision, document_json, created_at, change_reason) VALUES (?, ?, ?, ?, ?, ?)').run(id, owner, expected + 1, doc, now, 'update');
    })();
    return this.get(owner, id);
  }
}
