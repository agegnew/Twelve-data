// The JSON export says whether it holds every match. The server stores at most 1,000 matches, so its last page can
// end (nextCursor null) while the summary counts more: then the file must not claim to be complete.
import type { Evidence, QueryEvaluationResponse } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { buildEvidenceJson, type ExportInput } from './evidenceFormat.ts';

const evidence = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `evd_${String(i).padStart(4, '0')}`, inputBarIds: [`b${i}`, `b${i + 1}`], formulaId: 'sma_cross_up_v1' }) as unknown as Evidence);

function exported(opts: { listed: number; matches: number | null; nextCursor: string | null }) {
  const evaluation = {
    evaluationId: 'evl_1',
    operation: 'query',
    snapshotId: 'snp_1',
    nextCursor: opts.nextCursor,
    summary: opts.matches === null ? undefined : { endpoints: 5000, evaluated: 5000, matches: opts.matches, noMatch: 0, insufficient: 0, unavailable: 0 },
  } as unknown as QueryEvaluationResponse;
  const input: ExportInput = {
    query: { kind: 'sma_cross', period: 20, direction: 'up' },
    evaluation,
    snapshot: null,
    evidence: evidence(opts.listed),
    searchRange: { fromBarId: 'b0', toBarId: 'b9' },
    endpointTime: () => null,
    exportedAt: '2026-12-13T10:00:00Z',
  };
  return JSON.parse(buildEvidenceJson(input)) as { evaluation: { evidenceCount: number; allEvidenceIncluded: boolean } };
}

describe('evidence export completeness', () => {
  it('is complete only when the last page is reached and every counted match is listed', () => {
    expect(exported({ listed: 3, matches: 3, nextCursor: null }).evaluation).toMatchObject({ evidenceCount: 3, allEvidenceIncluded: true });
    // The server kept 1,000 of 1,500 matches: no next page, yet not everything is here.
    expect(exported({ listed: 1000, matches: 1500, nextCursor: null }).evaluation).toMatchObject({ evidenceCount: 1000, allEvidenceIncluded: false });
    // Paging stopped early.
    expect(exported({ listed: 200, matches: 200, nextCursor: 'cur_2' }).evaluation.allEvidenceIncluded).toBe(false);
    // An older server without a summary: the list end is all there is to go on.
    expect(exported({ listed: 4, matches: null, nextCursor: null }).evaluation.allEvidenceIncluded).toBe(true);
  });
});
