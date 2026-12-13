// Unit tests for the browser's pure analysis helpers (rule drafts, price input, evidence text, CSV/JSON export).
// They live here because vitest only collects packages/*/test and apps/api/test; the modules under test import
// nothing from the DOM or React. Expected values are worked out by hand in the comments.
import type { Evidence, QueryEvaluationResponse, Snapshot } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildEvidenceCsv,
  buildEvidenceJson,
  csvCell,
  displayAgainst,
  displayDecimal,
  displayPct,
  exportFileName,
  operandLabel,
  predicateLine,
  priorHighBarId,
  reasonText,
  ruleSentence,
  separatingDecimals,
  signedThresholdPct,
  type ExportInput,
} from '../../../apps/web/src/components/evidenceFormat.ts';
import { decimalsOf, normalizePrice, priceFromChart, stepFor, stepPrice } from '../../../apps/web/src/state/priceInput.ts';
import {
  DEFAULT_DRAFT,
  draftQuery,
  draftWithQuery,
  normalizeThreshold,
  parseWholeNumber,
  queryLookback,
  ruleKey,
  withSmaIndicator,
} from '../../../apps/web/src/state/ruleModel.ts';

const H = (c: string) => c.repeat(64);

describe('rule drafts', () => {
  it('validates thresholds as nonnegative decimal strings without floats', () => {
    expect(normalizeThreshold('2.5')).toBe('2.5');
    expect(normalizeThreshold(' 02.50 ')).toBe('2.50');
    expect(normalizeThreshold('.5')).toBe('0.5');
    expect(normalizeThreshold('000')).toBe('0');
    expect(normalizeThreshold('0.1000000000000000055511151231257827')).toBe('0.1000000000000000055511151231257827');
    for (const bad of ['', '-1', '1e3', '5.', '1,5', 'abc', '+2']) expect(normalizeThreshold(bad)).toBeNull();
  });

  it('accepts whole numbers only inside the contract bounds', () => {
    expect(parseWholeNumber('20', 2, 500)).toBe(20);
    expect(parseWholeNumber('500', 2, 500)).toBe(500);
    for (const bad of ['1', '501', '2.5', '', ' ', '-3', '1e2']) expect(parseWholeNumber(bad, 2, 500)).toBeNull();
  });

  it('builds each family query from the draft and keeps other families intact', () => {
    expect(draftQuery(DEFAULT_DRAFT)).toEqual({ kind: 'sma_cross', period: 20, direction: 'up' });
    const ret = draftWithQuery(DEFAULT_DRAFT, { kind: 'return', intervals: 3, direction: 'down', thresholdPct: '1.5' });
    expect(draftQuery(ret)).toEqual({ kind: 'return', intervals: 3, direction: 'down', thresholdPct: '1.5' });
    expect(ret.period).toBe(20); // the average line keeps its period
    const ph = draftWithQuery(ret, { kind: 'prior_high_break', lookback: 7 });
    expect(draftQuery(ph)).toEqual({ kind: 'prior_high_break', lookback: 7 });
    expect(ph.thresholdPct).toBe('1.5');
  });

  it('knows how many earlier bars each family needs and gives each rule a stable key', () => {
    expect(queryLookback({ kind: 'sma_cross', period: 20, direction: 'up' })).toBe(20); // closes t-20..t
    expect(queryLookback({ kind: 'return', intervals: 5, direction: 'up', thresholdPct: '1' })).toBe(5); // k+1 closes
    expect(queryLookback({ kind: 'prior_high_break', lookback: 10 })).toBe(10);
    expect(ruleKey({ kind: 'return', intervals: 5, direction: 'up', thresholdPct: '1' })).not.toBe(ruleKey({ kind: 'return', intervals: 5, direction: 'up', thresholdPct: '1.5' }));
  });

  it('updates only the first SMA indicator and keeps the rest of the view', () => {
    expect(withSmaIndicator([{ kind: 'ema', period: 50 }, { kind: 'sma', period: 20 }, { kind: 'sma', period: 200 }], 30)).toEqual([
      { kind: 'ema', period: 50 },
      { kind: 'sma', period: 30 },
      { kind: 'sma', period: 200 },
    ]);
    expect(withSmaIndicator([{ kind: 'rsi', period: 14 }], 20)).toEqual([{ kind: 'sma', period: 20 }, { kind: 'rsi', period: 14 }]);
  });
});

describe('hypothetical price input', () => {
  it('accepts only positive decimals', () => {
    expect(normalizePrice('101')).toBe('101');
    expect(normalizePrice('.5')).toBe('0.5');
    for (const bad of ['0', '0.00', '-1', '', 'x']) expect(normalizePrice(bad)).toBeNull();
  });

  it('steps by about a thousandth of the price, never finer than the quote', () => {
    expect(stepFor('100.00')).toBe('0.1'); // magnitude 2 → 10^-1
    expect(stepFor('101200.12')).toBe('100'); // magnitude 5 → 10^2
    expect(stepFor('1.08532')).toBe('0.001'); // magnitude 0 → 10^-3
    expect(stepFor('0.000123')).toBe('0.000001'); // 10^-7 is finer than 6 decimals → 10^-6
    expect(decimalsOf('101.20')).toBe(2);
  });

  it('steps exactly in decimal and refuses non-positive results', () => {
    expect(stepPrice('100.00', '0.1', 1, 1, 2)).toBe('100.10');
    expect(stepPrice('100.00', '0.1', -1, 10, 2)).toBe('99.00');
    expect(stepPrice('0.1', '0.1', -1)).toBeNull();
    // 0.1 + 0.2 is 0.3 exactly here, unlike binary floating point.
    expect(stepPrice('0.1', '0.2', 1)).toBe('0.3');
  });

  it('turns a drag coordinate into a string at the quote precision', () => {
    expect(priceFromChart(100.0526, 2)).toBe('100.05');
    expect(priceFromChart(-1, 2)).toBeNull();
    expect(priceFromChart(Number.NaN, 2)).toBeNull();
  });
});

describe('display rounding', () => {
  it('rounds half to even and reports when it rounded', () => {
    expect(displayDecimal('100.0526315789473684210526315789473684211', 4)).toEqual({ text: '100.0526', exact: '100.0526315789473684210526315789473684211', rounded: true });
    expect(displayDecimal('101.20', 4)).toEqual({ text: '101.20', exact: '101.20', rounded: false });
    expect(displayDecimal('1.00005', 4).text).toBe('1.0000'); // tie → even digit 0
    expect(displayDecimal('1.00015', 4).text).toBe('1.0002'); // tie → even digit 2
  });

  it('formats percentages with a sign', () => {
    expect(displayPct('3.125').text).toBe('+3.12'.concat('%')); // tie → even
    expect(displayPct('3.135').text).toBe('+3.14%');
    expect(displayPct('-0.4')).toEqual({ text: '−0.40%', exact: '-0.4', rounded: false });
    expect(displayPct('0').text).toBe('0.00%');
    expect(displayPct('-0.001').text).toBe('0.00%'); // rounds to zero: no sign
  });
});

describe('comparisons never display as ties', () => {
  it('adds decimals until the two sides differ', () => {
    // R = 0.50460… vs threshold 0.5: equal at 2 dp (0.50 / 0.50), distinct at 3 dp (0.505 / 0.500).
    expect(separatingDecimals('0.5046007717423567824280201840308696942713', '0.5')).toBe(3);
    expect(displayAgainst('0.5046007717423567824280201840308696942713', '0.5', 2, true).text).toBe('+0.505%');
    // An average a hair below the close: 100.00 vs 99.99996 needs 5 dp (100.00000 / 99.99996).
    expect(displayAgainst('99.99996', '100.00', 4).text).toBe('99.99996');
    expect(separatingDecimals('1.5', '1.5')).toBe(2);
    expect(displayAgainst('3.14159', undefined, 2, true).text).toBe('+3.14%');
  });

  it('signs the threshold a return is compared with', () => {
    expect(signedThresholdPct('return_up_v1', '1.5')).toBe('1.5');
    expect(signedThresholdPct('return_down_v1', '1.5')).toBe('-1.5');
    expect(signedThresholdPct('return_down_v1', '0.00')).toBe('0.00');
  });
});

describe('formula text', () => {
  it('states the exact predicate of each formula', () => {
    expect(predicateLine('sma_cross_up_v1')).toBe('C[t-1] ≤ SMA[t-1] and C[t] > SMA[t]');
    expect(predicateLine('sma_cross_down_v1')).toBe('C[t-1] ≥ SMA[t-1] and C[t] < SMA[t]');
    expect(predicateLine('return_up_v1')).toBe('R = 100 × (C[t]/C[t-k] − 1) > threshold');
    expect(predicateLine('return_down_v1')).toBe('R = 100 × (C[t]/C[t-k] − 1) < −threshold');
    expect(predicateLine('prior_high_break_v1')).toBe('C[t] > max(H[t-N..t-1])');
    expect(predicateLine('unknown')).toBeNull();
  });

  it('labels operands in plain words', () => {
    expect(operandLabel('previousSma', 20)).toBe('Previous 20-bar average');
    expect(operandLabel('currentSma', 20)).toBe('20-bar average');
    expect(operandLabel('baselineClose', 5)).toBe('Close 5 bars earlier');
    expect(operandLabel('baselineClose', 1)).toBe('Close 1 bar earlier');
    expect(operandLabel('priorHigh', 20)).toBe('Highest high of the previous 20 bars');
    expect(operandLabel('preceding19Sum', 20)).toBe('Sum of the last 19 closes');
    expect(operandLabel('somethingNew', 3)).toBe('somethingNew');
  });

  it('describes each rule in one sentence', () => {
    expect(ruleSentence({ kind: 'sma_cross', period: 20, direction: 'up' })).toBe('A match is a close above its 20-bar average, when the close before was at or below its own.');
    expect(ruleSentence({ kind: 'return', intervals: 1, direction: 'down', thresholdPct: '2' })).toBe('A match is a close more than 2% below the previous close.');
    expect(ruleSentence({ kind: 'prior_high_break', lookback: 1 })).toBe('A match is a close above the highest high of the 1 bar before it. Its own high is not counted.');
    expect(reasonText('INSUFFICIENT_WARMUP', 1, 20)).toBe('1 close near the start needs 20 earlier bars');
  });

  it('finds the bar that set the prior high by exact decimal equality', () => {
    const highs: Record<string, string> = { a: '10', b: '12.0', c: '12', d: '11' };
    const e = { inputBarIds: ['a', 'b', 'c', 'd'], operands: [{ name: 'priorHigh', value: '12', unit: 'USD' }] };
    expect(priorHighBarId(e, (id) => highs[id])).toBe('b'); // 12.0 = 12, and the engine keeps the first maximum
    expect(priorHighBarId(e, () => undefined)).toBeNull();
  });
});

// ------------------------------------------------------------------ export
const snapshot: Snapshot = {
  id: 'snp_1',
  investigationId: 'inv_1',
  viewRevision: 3,
  series: { seriesKey: 'demo', provider: 'synthetic_fixture', symbol: 'DEMO/USD', venue: null, assetType: 'synthetic', currency: 'USD', exchangeTimezone: 'UTC', interval: '1min', sessionPolicy: 'continuous', adjustment: 'none', priceBasis: 'trade' },
  dataRevision: 'drv_7',
  engineVersion: 'trace-engine-0.1.0',
  capturedAt: '2026-12-13T14:06:00Z',
  cutoffAt: null,
  context: { visibleRange: null, selectedRange: null, searchRange: { fromBarId: 'b1', toBarId: 'b9' }, warmupRange: null },
  policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
  contentHash: H('c'),
  barCount: 9,
};

function ev(id: string, ids: string[], operands: Evidence['operands'], formulaId: string, result: Evidence['result'] = null): Evidence {
  return { id, snapshotId: 'snp_1', queryHash: H('a'), status: 'match', inputBarIds: ids, operands, formulaId, result, reasons: [] };
}

const evaluation: QueryEvaluationResponse = {
  requestId: 'req_1',
  evaluationId: 'evl_1',
  snapshotId: 'snp_1',
  dataRevision: 'drv_7',
  engineVersion: 'trace-engine-0.1.0',
  queryHash: H('a'),
  status: 'complete',
  policy: { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' },
  evidence: [],
  reasons: [],
  operation: 'query',
  matches: [],
  nextCursor: null,
  summary: { endpoints: 9, evaluated: 7, matches: 2, noMatch: 5, insufficient: 2, unavailable: 0 },
};

function input(evidence: Evidence[]): ExportInput {
  const times: Record<string, string> = { b4: '2026-12-13T14:03:00Z', b9: '2026-12-13T14:05:00Z' };
  return {
    query: { kind: 'return', intervals: 2, direction: 'down', thresholdPct: '1.5' },
    evaluation,
    snapshot,
    evidence,
    searchRange: { fromBarId: 'b1', toBarId: 'b9' },
    endpointTime: (id) => times[id] ?? null,
    exportedAt: '2026-12-13T15:00:00.000Z',
  };
}

const retOps = (b: string, c: string, r: string): Evidence['operands'] => [
  { name: 'baselineClose', value: b, unit: 'USD' },
  { name: 'currentClose', value: c, unit: 'USD' },
  { name: 'returnPct', value: r, unit: '%' },
  { name: 'thresholdPct', value: '1.5', unit: '%' },
];

describe('export', () => {
  it('quotes CSV cells per RFC 4180 and neutralises spreadsheet formulas, but never touches decimals', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('-3.2')).toBe('-3.2');
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('-x')).toBe("'-x");
    expect(csvCell('@cmd')).toBe("'@cmd");
  });

  it('writes one CSV row per evidence item with exact operand strings', () => {
    // b2 → b4: 100.00 → 98.40 is R = 100 × (98.40/100.00 − 1) = −1.6, below −1.5.
    const e1 = ev('evd_1', ['b2', 'b3', 'b4'], retOps('100.00', '98.40', '-1.6'), 'return_down_v1', { value: '-1.6', unit: '%' });
    // b7 → b9: 3 → 2.9 is R = −3.333…, kept to the engine's 40 significant digits.
    const e2 = ev('evd_2', ['b7', 'b8', 'b9'], retOps('3', '2.9', '-3.333333333333333333333333333333333333333'), 'return_down_v1', { value: '-3.333333333333333333333333333333333333333', unit: '%' });
    const csv = buildEvidenceCsv(input([e1, e2]));
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'endpoint_time,endpoint_bar_id,status,formula,baselineClose,baselineClose_unit,currentClose,currentClose_unit,returnPct,returnPct_unit,thresholdPct,thresholdPct_unit,result_value,result_unit,reasons,evidence_id,snapshot_id,query_hash',
    );
    expect(lines[1]).toBe(`2026-12-13T14:03:00Z,b4,match,return_down_v1,100.00,USD,98.40,USD,-1.6,%,1.5,%,-1.6,%,,evd_1,snp_1,${H('a')}`);
    expect(lines[2]).toContain(',b9,match,return_down_v1,3,USD,2.9,USD,-3.333333333333333333333333333333333333333,%,1.5,%,');
    expect(lines[3]).toBe('');
    expect(lines).toHaveLength(4);
  });

  it('leaves operand columns empty where an item lacks them and reports unknown times as empty', () => {
    const a = ev('evd_a', ['x1', 'x2'], [{ name: 'priorHigh', value: '10', unit: 'USD' }, { name: 'currentClose', value: '10.5', unit: 'USD' }], 'prior_high_break_v1');
    const b = ev('evd_b', ['y1', 'y2'], [{ name: 'currentClose', value: '11', unit: 'USD' }], 'prior_high_break_v1');
    const [header, rowA, rowB] = buildEvidenceCsv(input([a, b])).split('\r\n');
    expect(header).toContain('priorHigh,priorHigh_unit,currentClose,currentClose_unit,result_value');
    expect(rowA!.startsWith(',x2,match,prior_high_break_v1,10,USD,10.5,USD,,,')).toBe(true);
    expect(rowB!.startsWith(',y2,match,prior_high_break_v1,,,11,USD,,,')).toBe(true);
  });

  it('writes JSON with snapshot identity, hashes and every evidence item, keeping decimals as exact strings', () => {
    const e1 = ev('evd_1', ['b2', 'b3', 'b4'], retOps('100.00', '98.40', '-1.6'), 'return_down_v1', { value: '-1.6', unit: '%' });
    const doc = JSON.parse(buildEvidenceJson(input([e1])));
    expect(doc.format).toBe('trace.evaluation-export.v1');
    expect(doc.dataSource).toBe('Synthetic feed generated by Trace, not market data');
    expect(doc.rule.predicate).toBe('R = 100 × (C[t]/C[t-k] − 1) < −threshold');
    // The summary counts 2 matches and this file holds 1, so it does not claim to hold all of them.
    expect(doc.evaluation).toMatchObject({ evaluationId: 'evl_1', queryHash: H('a'), engineVersion: 'trace-engine-0.1.0', allEvidenceIncluded: false, evidenceCount: 1 });
    expect(doc.snapshot).toMatchObject({ id: 'snp_1', contentHash: H('c'), dataRevision: 'drv_7', barCount: 9 });
    expect(doc.evidence[0]).toMatchObject({ id: 'evd_1', endpointBarId: 'b4', endpointTime: '2026-12-13T14:03:00Z' });
    expect(doc.evidence[0].operands[0]).toEqual({ name: 'baselineClose', value: '100.00', unit: 'USD' }); // trailing zeros kept
  });

  it('claims all evidence only when the last page is read and the file holds every match the summary counts', () => {
    const e1 = ev('evd_1', ['b2', 'b3', 'b4'], retOps('100.00', '98.40', '-1.6'), 'return_down_v1', { value: '-1.6', unit: '%' });
    const e2 = ev('evd_2', ['b7', 'b8', 'b9'], retOps('3', '2.9', '-3.333333333333333333333333333333333333333'), 'return_down_v1', { value: '-3.333333333333333333333333333333333333333', unit: '%' });
    const evalOf = (inp: ExportInput) => JSON.parse(buildEvidenceJson(inp)).evaluation;
    // summary.matches 2, both items present, no further page
    expect(evalOf(input([e1, e2]))).toMatchObject({ allEvidenceIncluded: true, evidenceCount: 2 });
    // both items present but the server says another page exists
    expect(evalOf({ ...input([e1, e2]), evaluation: { ...evaluation, nextCursor: 'cur_2' } })).toMatchObject({ allEvidenceIncluded: false });
    // the server's last page ended (stored matches capped) before the summary's 2 matches
    expect(evalOf(input([e1]))).toMatchObject({ allEvidenceIncluded: false, evidenceCount: 1 });
  });

  it('names files safely', () => {
    expect(exportFileName(snapshot, 'evl_1', 'csv')).toBe('trace-DEMO-USD-1min-evl_1.csv');
    expect(exportFileName(null, 'evl_1', 'json')).toBe('trace-evl_1.json');
  });
});
