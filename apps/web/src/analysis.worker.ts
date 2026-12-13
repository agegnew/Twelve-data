/// <reference lib="webworker" />
// Fast local preview using the same pure engine the server uses. Its answers are labelled as previews until the
// server returns the snapshot-bound result; every reply carries its requestId and data revision back so the caller
// can drop anything superseded.
import type { Bar, CollectionStatus, EvaluationSummary, GapPolicy, Policy, Query, ScenarioResult } from '@trace/contracts';
import { ENGINE_VERSION, evaluateQuery, nextCloseScenario } from '@trace/engine';

export interface PreviewJob {
  requestId: string;
  dataRevision: string;
  bars: Bar[];
  query: Query;
  scope: { fromIndex: number; toIndex: number };
  policy: Policy;
  unit: string;
}

export interface PreviewResult {
  requestId: string;
  dataRevision: string;
  engineVersion: string;
  matchBarIds: string[];
  summary: EvaluationSummary;
  status: CollectionStatus;
  /** Why endpoints could not be checked, by reason code. */
  reasonCounts: Record<string, number>;
}

/** Hypothetical next close on bars[anchorIndex]; `bars` only needs the N bars ending at the anchor. */
export interface NextCloseJob {
  requestId: string;
  dataRevision: string;
  bars: Bar[];
  anchorIndex: number;
  period: number;
  assumedNextClose: string;
  gapPolicy: GapPolicy;
}

export interface NextClosePreview {
  requestId: string;
  dataRevision: string;
  engineVersion: string;
  status: CollectionStatus;
  scenario: Omit<ScenarioResult, 'baseSnapshotId'>;
}

export type WorkerRequest = { type: 'rule'; job: PreviewJob } | { type: 'next_close'; job: NextCloseJob };
export type WorkerReply =
  | { type: 'rule'; requestId: string; result: PreviewResult }
  | { type: 'next_close'; requestId: string; result: NextClosePreview }
  | { type: 'error'; requestId: string; message: string };

function previewRule(job: PreviewJob): PreviewResult {
  const r = evaluateQuery({ bars: job.bars, query: job.query, scope: job.scope, policy: job.policy, unit: job.unit });
  const reasonCounts: Record<string, number> = {};
  for (const e of r.endpoints) {
    if (e.status === 'match' || e.status === 'no_match') continue;
    for (const code of e.reasons) reasonCounts[code] = (reasonCounts[code] ?? 0) + 1;
  }
  return {
    requestId: job.requestId,
    dataRevision: job.dataRevision,
    engineVersion: ENGINE_VERSION,
    matchBarIds: r.endpoints.filter((e) => e.status === 'match').map((e) => e.endpointBarId),
    summary: r.summary,
    status: r.status,
    reasonCounts,
  };
}

function previewNextClose(job: NextCloseJob): NextClosePreview {
  const r = nextCloseScenario({ bars: job.bars, anchorIndex: job.anchorIndex, period: job.period, gapPolicy: job.gapPolicy, assumedNextClose: job.assumedNextClose });
  return { requestId: job.requestId, dataRevision: job.dataRevision, engineVersion: ENGINE_VERSION, status: r.status, scenario: r.scenario };
}

const post = (reply: WorkerReply) => (self as unknown as Worker).postMessage(reply);

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type === 'rule') post({ type: 'rule', requestId: req.job.requestId, result: previewRule(req.job) });
    else post({ type: 'next_close', requestId: req.job.requestId, result: previewNextClose(req.job) });
  } catch (err) {
    // Never die silently: the caller keeps waiting for the server result and labels the preview as missing.
    post({ type: 'error', requestId: req.job.requestId, message: err instanceof Error ? err.message : 'Preview failed.' });
  }
};
