// Wire contracts shared by the API and the browser. Mirrors the core of
// trace-documentation/.../specs/openapi.yaml and websocket.schema.json.
// Financial values are decimal strings; counts and viewRevision are integers;
// dataRevision is an opaque string.
import { z } from 'zod';

export const Id = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const DecimalStr = z.string().max(64).regex(/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/);
export const NonnegativeDecimalStr = z.string().max(64).regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/);
export const DateTime = z.string().max(40).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
const ReasonCode = z.string().min(1).max(64);

export const BarRange = z.strictObject({ fromBarId: Id, toBarId: Id });
export type BarRange = z.infer<typeof BarRange>;

export const BarTime = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('instant'), timestamp: DateTime }),
  z.strictObject({ kind: z.literal('session_date'), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
]);
export type BarTime = z.infer<typeof BarTime>;

export const SeriesIdentity = z.strictObject({
  seriesKey: Id,
  provider: z.string().min(1).max(64),
  symbol: z.string().min(1).max(64),
  venue: z.string().min(1).max(64).nullable(),
  assetType: z.string().min(1).max(32),
  currency: z.string().min(1).max(12),
  exchangeTimezone: z.string().min(1).max(64),
  interval: z.string().min(1).max(16),
  sessionPolicy: z.string().min(1).max(32),
  adjustment: z.string().min(1).max(32),
  priceBasis: z.string().min(1).max(64),
});
export type SeriesIdentity = z.infer<typeof SeriesIdentity>;

export const BarQuality = z.strictObject({
  phase: z.enum(['forming', 'interval_ended', 'unknown']),
  observedCoverage: z.enum(['partial', 'continuous_connection', 'gap', 'unknown']),
  reconciliation: z.enum(['pending', 'provider_reconciled']),
  reasons: z.array(ReasonCode).max(20),
});
export type BarQuality = z.infer<typeof BarQuality>;

export const Bar = z.strictObject({
  id: Id,
  time: BarTime,
  endAt: DateTime.nullable(),
  open: DecimalStr,
  high: DecimalStr,
  low: DecimalStr,
  close: DecimalStr,
  volume: NonnegativeDecimalStr.nullable(),
  volumeMeaning: z.enum(['interval', 'unavailable']),
  origin: z.enum(['provider_history', 'stream_aggregate']),
  quality: BarQuality,
});
export type Bar = z.infer<typeof Bar>;

export const SmaCrossQuery = z.strictObject({
  kind: z.literal('sma_cross'),
  period: z.number().int().min(2).max(500),
  direction: z.enum(['up', 'down']),
});
export const ReturnQuery = z.strictObject({
  kind: z.literal('return'),
  intervals: z.number().int().min(1).max(500),
  direction: z.enum(['up', 'down']),
  thresholdPct: NonnegativeDecimalStr,
});
export const PriorHighQuery = z.strictObject({
  kind: z.literal('prior_high_break'),
  lookback: z.number().int().min(1).max(500),
});
export const Query = z.discriminatedUnion('kind', [ReturnQuery, SmaCrossQuery, PriorHighQuery]);
export type Query = z.infer<typeof Query>;
export type SmaCrossQuery = z.infer<typeof SmaCrossQuery>;

export const BarPolicy = z.enum(['ended_provider_reconciled', 'allow_provisional']);
export const GapPolicy = z.enum(['require_covered_window', 'available_bars']);
export type GapPolicy = z.infer<typeof GapPolicy>;
export const Policy = z.strictObject({ barPolicy: BarPolicy, gapPolicy: GapPolicy });
export type Policy = z.infer<typeof Policy>;

// Indicators drawn on the chart and saved with the view. ema/rsi/bbands are implementation extensions (2026-12-12).
export const Indicator = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sma'), period: z.number().int().min(2).max(500) }),
  z.strictObject({ kind: z.literal('ema'), period: z.number().int().min(2).max(500) }),
  z.strictObject({ kind: z.literal('rsi'), period: z.number().int().min(2).max(100) }),
  z.strictObject({ kind: z.literal('bbands'), period: z.number().int().min(2).max(500), k: NonnegativeDecimalStr }),
]);
export type Indicator = z.infer<typeof Indicator>;
export const Episode = z.strictObject({ snapshotId: Id, anchorBarId: Id });
export const ReplayContext = z.strictObject({
  kind: z.enum(['historical_current_revision', 'recorded_observations']),
  cutoffAt: DateTime,
});

export const ViewContext = z.strictObject({
  visibleRange: BarRange.nullable(),
  selectedRange: BarRange.nullable(),
  searchRange: BarRange.nullable(),
  warmupRange: BarRange.nullable(),
});
export type ViewContext = z.infer<typeof ViewContext>;

export const Widget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('price'), snapshotId: Id, range: BarRange }),
  z.strictObject({ kind: z.literal('evidence'), evidenceIds: z.array(Id).min(1).max(20) }),
  z.strictObject({ kind: z.literal('comparison'), evaluationId: Id }),
  z.strictObject({ kind: z.literal('sensitivity'), evaluationId: Id }),
]);

export const DataMode = z.enum(['live', 'snapshot', 'replay', 'scenario']);
export type DataMode = z.infer<typeof DataMode>;

export const ViewDocument = z.strictObject({
  seriesKey: Id.nullable(),
  dataMode: DataMode,
  viewMode: z.enum(['chart', 'comparison', 'briefing']),
  followLatest: z.boolean(),
  context: ViewContext,
  query: Query.nullable(),
  indicators: z.array(Indicator).max(5),
  selectedEvidenceIds: z.array(Id).max(20),
  snapshotId: Id.nullable(),
  scenarioEvaluationId: Id.nullable(),
  replay: ReplayContext.nullable(),
  comparisonEpisodes: z.array(Episode).max(3),
  widgets: z.array(Widget).max(3),
});
export type ViewDocument = z.infer<typeof ViewDocument>;

const Revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const InvestigationCreateRequest = z.strictObject({
  title: z.string().min(1).max(100),
  view: ViewDocument,
});
export const InvestigationUpdateRequest = z.strictObject({
  expectedViewRevision: Revision,
  title: z.string().min(1).max(100).optional(),
  view: ViewDocument,
});
export type InvestigationUpdateRequest = z.infer<typeof InvestigationUpdateRequest>;

export const Investigation = z.strictObject({
  id: Id,
  title: z.string().min(1).max(100),
  viewRevision: Revision,
  view: ViewDocument,
  createdAt: DateTime,
  updatedAt: DateTime,
});
export type Investigation = z.infer<typeof Investigation>;

export const SnapshotCaptureRequest = z.strictObject({
  expectedViewRevision: Revision,
  seriesKey: Id,
  requestedDataRevision: Id,
  allowNewerRevision: z.boolean().default(false),
  context: ViewContext,
  policy: Policy,
  cutoffAt: DateTime.nullable(),
});
export type SnapshotCaptureRequest = z.infer<typeof SnapshotCaptureRequest>;

export const Snapshot = z.strictObject({
  id: Id,
  investigationId: Id,
  viewRevision: Revision,
  series: SeriesIdentity,
  dataRevision: Id,
  engineVersion: z.string().min(1).max(64),
  capturedAt: DateTime,
  cutoffAt: DateTime.nullable(),
  context: ViewContext,
  policy: Policy,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  barCount: z.number().int().min(0).max(5000),
});
export type Snapshot = z.infer<typeof Snapshot>;

export const Operand = z.strictObject({
  name: z.string().min(1).max(64),
  value: DecimalStr,
  unit: z.string().min(1).max(32),
});
export type Operand = z.infer<typeof Operand>;

export const EvidenceStatus = z.enum(['match', 'no_match', 'insufficient_data', 'unavailable']);
export type EvidenceStatus = z.infer<typeof EvidenceStatus>;
export const CollectionStatus = z.enum(['complete', 'partial', 'insufficient_data', 'unavailable']);
export type CollectionStatus = z.infer<typeof CollectionStatus>;

export const Evidence = z.strictObject({
  id: Id,
  snapshotId: Id,
  queryHash: z.string().regex(/^[a-f0-9]{64}$/),
  status: EvidenceStatus,
  inputBarIds: z.array(Id).max(1000),
  operands: z.array(Operand).max(20),
  formulaId: z.string().min(1).max(64),
  result: z.strictObject({ value: DecimalStr, unit: z.string().min(1).max(32) }).nullable(),
  reasons: z.array(ReasonCode).max(20),
});
export type Evidence = z.infer<typeof Evidence>;

export const QueryEvaluationRequest = z.strictObject({
  kind: z.literal('query'),
  query: Query,
  scope: BarRange,
  barPolicy: BarPolicy.default('ended_provider_reconciled'),
  gapPolicy: GapPolicy.default('require_covered_window'),
  limit: z.number().int().min(1).max(200).default(100),
  cursor: z.string().min(1).max(256).optional(),
});
export type QueryEvaluationRequest = z.infer<typeof QueryEvaluationRequest>;

// Other evaluation kinds are planned extensions; the API answers them with
// 422 FEATURE_NOT_ENABLED after recognising the kind.
export const EvaluationKind = z.enum(['query', 'claim', 'next_close', 'sensitivity', 'comparison']);

export const EvaluationSummary = z.strictObject({
  endpoints: z.number().int().min(0),
  evaluated: z.number().int().min(0),
  matches: z.number().int().min(0),
  noMatch: z.number().int().min(0),
  insufficient: z.number().int().min(0),
  unavailable: z.number().int().min(0),
});
export type EvaluationSummary = z.infer<typeof EvaluationSummary>;

export const QueryEvaluationResponse = z.strictObject({
  requestId: Id,
  evaluationId: Id,
  snapshotId: Id,
  dataRevision: Id,
  engineVersion: z.string().min(1).max(64),
  queryHash: z.string().regex(/^[a-f0-9]{64}$/),
  status: CollectionStatus,
  policy: Policy,
  evidence: z.array(Evidence).max(200),
  reasons: z.array(ReasonCode).max(20),
  operation: z.literal('query'),
  matches: z.array(Id).max(200),
  nextCursor: z.string().min(1).max(256).nullable(),
  summary: EvaluationSummary.optional(),
});
export type QueryEvaluationResponse = z.infer<typeof QueryEvaluationResponse>;

export interface SessionResponse { requestId: string; csrfToken: string; expiresAt: string }
export interface InstrumentsResponse {
  requestId: string;
  items: Array<{ symbol: string; name: string; venue: string | null; assetType: string; currency: string; seriesOptions: SeriesIdentity[] }>;
  nextCursor: string | null;
}
export interface SeriesResponse {
  requestId: string;
  series: SeriesIdentity;
  dataRevision: string;
  bars: Bar[];
  nextCursor: string | null;
  coverageReasons: string[];
}
export interface InvestigationResponse { requestId: string; investigation: Investigation }
export interface SnapshotCaptureResponse { requestId: string; capturedNewerRevision: boolean; snapshot: Snapshot }
export interface SnapshotResponse { requestId: string; snapshot: Snapshot; bars: Bar[]; nextCursor: string | null }
export interface EvidenceResponse { requestId: string; evidence: Evidence }

export const ErrorCode = z.enum([
  'INVALID_REQUEST',
  'AUTH_REQUIRED',
  'OPERATION_FORBIDDEN',
  'NOT_FOUND',
  'STALE_VIEW_REVISION',
  'STALE_DATA_REVISION',
  'UNSUPPORTED_OPERATION',
  'FEATURE_NOT_ENABLED',
  'RATE_LIMITED',
  'UPSTREAM_UNAVAILABLE',
  'INTERNAL',
  // Implementation extensions (AI analyst, bring-your-own-key).
  'AI_NOT_CONFIGURED',
  'AI_KEY_REJECTED',
  'AI_PROVIDER_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;
export interface ApiErrorBody {
  requestId: string;
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    currentViewRevision?: number;
    details?: Array<{ field: string; reason: string }>;
  };
}

// ---------------------------------------------------------------------------
// Browser WebSocket protocol, version 1 (/api/v1/stream)
// ---------------------------------------------------------------------------
export const PROTOCOL_VERSION = 1;
export const MAX_STREAM_SUBSCRIPTIONS = 5;

export const ClientMessage = z.discriminatedUnion('type', [
  z.strictObject({
    protocolVersion: z.literal(1),
    requestId: Id,
    type: z.literal('subscribe'),
    payload: z.strictObject({ seriesKeys: z.array(Id).min(1).max(MAX_STREAM_SUBSCRIPTIONS) }),
  }),
  z.strictObject({
    protocolVersion: z.literal(1),
    requestId: Id,
    type: z.literal('unsubscribe'),
    payload: z.strictObject({ seriesKeys: z.array(Id).min(1).max(MAX_STREAM_SUBSCRIPTIONS) }),
  }),
  z.strictObject({
    protocolVersion: z.literal(1),
    requestId: Id,
    type: z.literal('resync'),
    payload: z.strictObject({ seriesKeys: z.array(Id).min(1).max(MAX_STREAM_SUBSCRIPTIONS) }),
  }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export type TransportState = 'connecting' | 'live' | 'reconnecting' | 'degraded' | 'closed';

export interface FeedStatusPayload {
  transport: TransportState;
  source: string;
  lastObservationAt: string | null;
  detail: string | null;
}

interface ServerEnvelope<T extends string, P> {
  protocolVersion: 1;
  connectionId: string;
  seq: number;
  seriesKey: string | null;
  baseRevision: string | null;
  nextRevision: string | null;
  type: T;
  payload: P;
}

export type ServerMessage =
  | ServerEnvelope<'hello', { heartbeatIntervalMs: number; maxSubscriptions: number }>
  | ServerEnvelope<'series.snapshot', { series: SeriesIdentity; bars: Bar[]; reasons: string[] }>
  | ServerEnvelope<'bars.delta', { upserts: Bar[]; removedBarIds: string[]; reason: 'live' | 'correction' | 'reconciliation' | 'backfill'; sourceTime?: number; sentAt?: number }>
  | ServerEnvelope<'feed.status', FeedStatusPayload>
  | ServerEnvelope<'heartbeat', { serverTime: string }>
  | ServerEnvelope<'resync.required', { reason: string }>
  | ServerEnvelope<'error', { requestId: string | null; code: string; message: string }>;

export function emptyView(seriesKey: string | null): ViewDocument {
  return {
    seriesKey,
    dataMode: 'live',
    viewMode: 'chart',
    followLatest: true,
    context: { visibleRange: null, selectedRange: null, searchRange: null, warmupRange: null },
    query: null,
    indicators: [{ kind: 'sma', period: 20 }],
    selectedEvidenceIds: [],
    snapshotId: null,
    scenarioEvaluationId: null,
    replay: null,
    comparisonEpisodes: [],
    widgets: [],
  };
}

// ---------------------------------------------------------------------------
// AI analyst ("Ask Trace"). Agent turns follow specs/openapi.yaml AgentTurnRequest/AgentTurnResponse; fields marked
// "extension" are implementation additions. Provider keys are bring-your-own: the browser sends a key once, the
// server stores it encrypted per session and only ever returns a short hint.
// ---------------------------------------------------------------------------
export const AiProvider = z.enum(['gemini', 'anthropic', 'openai']);
export type AiProvider = z.infer<typeof AiProvider>;
export const AI_PROVIDER_LABEL: Record<AiProvider, string> = { gemini: 'Google Gemini', anthropic: 'Anthropic Claude', openai: 'OpenAI' };
export const AiModelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/, 'Not a valid model id.');
export const AiKeySource = z.enum(['own', 'server']);
export type AiKeySource = z.infer<typeof AiKeySource>;
const ApiKeyInput = z.string().trim().min(8, 'That key looks too short.').max(512).regex(/^[\x21-\x7e]+$/, 'Keys contain no spaces or special characters.');

export const AiSettingsUpdate = z.strictObject({
  provider: AiProvider,
  model: AiModelId,
  keySource: AiKeySource.default('own'),
  /** Omit to keep the key already stored for this provider. */
  apiKey: ApiKeyInput.optional(),
});
export type AiSettingsUpdate = z.infer<typeof AiSettingsUpdate>;

export interface AiServerProvider { provider: AiProvider; defaultModel: string | null }
export interface AiSettingsView {
  provider: AiProvider | null;
  model: string | null;
  keySource: AiKeySource | 'none';
  /** e.g. "…a1b2"; never the key itself. */
  keyHint: string | null;
  /** Providers for which the server operator supplied a shared key (usable without your own). */
  serverProviders: AiServerProvider[];
  updatedAt: string | null;
}
export interface AiSettingsResponse { requestId: string; settings: AiSettingsView }

export const AiModelsRequest = z.strictObject({
  provider: AiProvider,
  keySource: AiKeySource.default('own'),
  /** Omit to use the stored key for this provider. */
  apiKey: ApiKeyInput.optional(),
});
export type AiModelsRequest = z.infer<typeof AiModelsRequest>;
export interface AiModelInfo { id: string; label: string; recommended: boolean }
export interface AiModelsResponse { requestId: string; provider: AiProvider; models: AiModelInfo[] }
export interface AiTestResponse { requestId: string; ok: boolean; provider: AiProvider; model: string; latencyMs: number; message: string }

export const AgentToolName = z.enum(['readSnapshot', 'readEvidence', 'evaluateRule', 'evaluateNextClose', 'proposeView']);
export type AgentToolName = z.infer<typeof AgentToolName>;
export const AgentHistoryItem = z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(4000) });
export type AgentHistoryItem = z.infer<typeof AgentHistoryItem>;

export const AgentTurnRequest = z.strictObject({
  investigationId: Id,
  expectedViewRevision: Revision,
  snapshotId: Id,
  message: z.string().trim().min(1).max(2000),
  /** extension: earlier turns of this conversation, oldest first (text only). */
  history: z.array(AgentHistoryItem).max(24).default([]),
  /** extension: what is drawn on the chart right now (the analyst's own earlier drawings), one line each. */
  onChart: z.array(z.string().min(1).max(300)).max(40).default([]),
  /** extension: the evidence the person is looking at, so "this crossing" resolves. */
  selectedEvidenceId: Id.nullable().default(null),
  /** extension: a spoken turn; the provider is asked for the least thinking it accepts, to answer sooner. */
  fast: z.boolean().default(false),
});
export type AgentTurnRequest = z.infer<typeof AgentTurnRequest>;

export interface AgentToolTrace {
  tool: AgentToolName;
  status: 'succeeded' | 'failed';
  evidenceIds: string[];
  proposalId?: string;
  /** extension: validated tool input as the service ran it. */
  input?: Record<string, unknown>;
  /** extension: one-line plain-language result, written by the service (never by the model). */
  summary?: string;
  /** extension: set when the tool produced a stored evaluation the UI can show on the chart. */
  evaluationId?: string;
  query?: Query;
}

export interface AgentTurnResponse {
  requestId: string;
  snapshotId: string;
  viewRevision: number;
  status: 'answered' | 'unsupported' | 'unavailable';
  answer: string;
  evidenceIds: string[];
  toolTrace: AgentToolTrace[];
  needsOriginalView: boolean;
  /** extensions */
  turnId: string;
  provider: AiProvider;
  model: string;
  latencyMs: number;
  /** extension: latency of each tool call, same order as toolTrace. */
  toolLatencyMs: number[];
  /**
   * extension ("number firewall"): the model writes engine numbers as {{fact:<id>}} tokens, which the service replaces
   * with the exact decimal from `facts`. Any other numeric literal in the answer is compared (decimal equality, after
   * removing thousands separators) with the numbers in this turn's tool results, the user's message and earlier facts.
   * Numbers that match nothing are listed in `unverified`; the UI flags them as "not from the engine".
   */
  facts: AgentFact[];
  numberCheck: { verified: number; total: number; unverified: string[] };
  /** extension: what the analyst drew on the chart. Every price is a value observed in the snapshot, a fact, or a number from the question. */
  drawings?: AgentDrawing[];
  /** extension: the analyst cleared the chart before drawing (otherwise new drawings are added on top). */
  clearDrawings?: boolean;
  /** extension: what the analyst asked the workspace to do (switch series, indicators, zoom, alert, scan, echoes). */
  actions?: AgentAction[];
}

/**
 * Workspace actions the analyst can ask for ("talk to the chart"). The browser applies them, checking each against
 * what this workspace offers; the service only checks their form. Prices are exact decimals, like drawings.
 */
export type AgentAction =
  | { kind: 'series'; symbol: string | null; interval: string | null }
  | { kind: 'indicator'; op: 'add' | 'remove'; indicator: 'sma' | 'ema' | 'bbands' | 'rsi' | 'volume'; period: number | null; k: string | null }
  | { kind: 'zoom'; to: 'latest' | 'all' | 'bars' | 'bar'; bars: number | null; barId: string | null }
  | { kind: 'alert'; price: string; label: string }
  | { kind: 'scan'; period: number | null; direction: 'up' | 'down' }
  | { kind: 'echoes'; window: number | null; horizon: number | null }
  /** extension (phone calls): save the number the person gave in this message (international form). */
  | { kind: 'phone'; number: string }
  /** extension (phone calls): a price alert that also phones the person when it triggers. */
  | { kind: 'call'; price: string; label: string }
  /** extension (phone calls): phone the person after `minutes` with a short spoken reminder. */
  | { kind: 'remind'; minutes: number; text: string };
export const AGENT_MAX_ACTIONS = 4;

/** One engine-computed number an answer can cite (see packages/engine facts.ts). */
export type DrawTone = 'support' | 'resistance' | 'level' | 'bull' | 'bear' | 'note';
/**
 * What the analyst drew. Bars are referenced by id; "<id>+N" is N candles after that one (a projection past the
 * latest candle). Prices are exact decimals observed in the snapshot, facts, or numbers the person gave.
 */
export type AgentDrawing = (
  | { kind: 'line'; price: string; label: string; tone: DrawTone }
  | { kind: 'zone'; from: string; to: string; label: string; tone: DrawTone }
  | { kind: 'trend'; fromBarId: string; fromPrice: string; toBarId: string; toPrice: string; label: string }
  | { kind: 'circle'; barId: string; toBarId?: string; price: string | null; low?: string; high?: string; label: string; tone: DrawTone }
  | { kind: 'path'; points: Array<{ barId: string; price: string }>; label: string; tone: DrawTone }
  | { kind: 'box'; fromBarId: string; toBarId: string; low: string; high: string; label: string; tone: DrawTone }
  | { kind: 'arrow'; barId: string; price: string; direction: 'up' | 'down'; label: string; tone: DrawTone }
  | { kind: 'highlight'; fromBarId: string; toBarId: string; label: string; tone: DrawTone }
  | { kind: 'text'; barId: string; price: string; label: string; tone: DrawTone }
) & {
  /** Set when the person's own agent drew it through a live link (Agent Pen), not Trace's analyst. */
  by?: 'agent';
};

export interface AgentFact {
  id: string;
  label: string;
  value: string;
  unit: string;
  barIds: string[];
}

// AI routes (implementation extension):
//   GET/PUT/DELETE /api/v1/ai/settings   POST /api/v1/ai/models   POST /api/v1/ai/test
//   POST /api/v1/agent/turns             GET /api/v1/agent/turns?investigationId=…  (this session's recent turns)
export const AiTestRequest = z.strictObject({
  provider: AiProvider,
  model: AiModelId,
  keySource: AiKeySource.default('own'),
  /** Omit to use the stored key for this provider. */
  apiKey: ApiKeyInput.optional(),
});
export type AiTestRequest = z.infer<typeof AiTestRequest>;
export interface AgentTurnListResponse {
  requestId: string;
  turns: Array<{ turnId: string; createdAt: string; message: string; response: AgentTurnResponse }>;
}

// ---------------------------------------------------------------------------
// F09 next-close scenario (specs/openapi.yaml NextCloseEvaluationRequest / ScenarioResult / NextCloseEvaluationResponse)
// ---------------------------------------------------------------------------
export const NextCloseEvaluationRequest = z.strictObject({
  kind: z.literal('next_close'),
  anchorBarId: Id,
  period: z.number().int().min(2).max(500),
  /** Hypothetical close of the next completed bar. Must be > 0; it never enters market bars. */
  assumedNextClose: DecimalStr,
  barPolicy: z.literal('ended_provider_reconciled').default('ended_provider_reconciled'),
  gapPolicy: GapPolicy.default('require_covered_window'),
});
export type NextCloseEvaluationRequest = z.infer<typeof NextCloseEvaluationRequest>;

export const ScenarioState = z.enum(['match', 'no_match', 'insufficient_data', 'unavailable']);
export const ScenarioResult = z.strictObject({
  baseSnapshotId: Id,
  anchorBarId: Id,
  period: z.number().int().min(2).max(500),
  assumedNextClose: DecimalStr,
  previousClose: DecimalStr.nullable(),
  previousSma: DecimalStr.nullable(),
  /** S: sum of the N-1 eligible closes ending at the anchor bar. */
  precedingSum: DecimalStr.nullable(),
  /** S/(N-1): the next close is strictly above the next SMA exactly when it exceeds this value. */
  boundary: DecimalStr.nullable(),
  hypotheticalSma: DecimalStr.nullable(),
  positionVsSma: z.enum(['above', 'at', 'below', 'insufficient_data', 'unavailable']),
  nextAboveSma: ScenarioState,
  newUpwardCross: ScenarioState,
  inputBarIds: z.array(Id).max(501),
  reasons: z.array(ReasonCode).max(20),
});
export type ScenarioResult = z.infer<typeof ScenarioResult>;

export const NextCloseEvaluationResponse = z.strictObject({
  requestId: Id,
  evaluationId: Id,
  snapshotId: Id,
  dataRevision: Id,
  engineVersion: z.string().min(1).max(64),
  queryHash: z.string().regex(/^[a-f0-9]{64}$/),
  status: CollectionStatus,
  policy: Policy,
  evidence: z.array(Evidence).max(200),
  reasons: z.array(ReasonCode).max(20),
  operation: z.literal('next_close'),
  scenario: ScenarioResult,
});
export type NextCloseEvaluationResponse = z.infer<typeof NextCloseEvaluationResponse>;

// ---------------------------------------------------------------------------
// Implementation extension: "what happened next". Observed forward returns after each matched endpoint,
// computed only from bars frozen in the evaluation's snapshot. Never a prediction.
// GET /api/v1/evaluations/{evaluationId}/outcomes?horizons=5,10,20
// ---------------------------------------------------------------------------
export const OutcomeHorizonSummary = z.strictObject({
  bars: z.number().int().min(1).max(500),
  matches: z.number().int().min(0),
  observed: z.number().int().min(0),
  higher: z.number().int().min(0),
  lower: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  insufficient: z.number().int().min(0),
  unavailable: z.number().int().min(0),
  medianReturnPct: DecimalStr.nullable(),
  meanReturnPct: DecimalStr.nullable(),
});
export type OutcomeHorizonSummary = z.infer<typeof OutcomeHorizonSummary>;
export const OutcomeEndpoint = z.strictObject({
  evidenceId: Id,
  endpointBarId: Id,
  returns: z.array(
    z.strictObject({
      bars: z.number().int().min(1).max(500),
      status: z.enum(['observed', 'insufficient_data', 'unavailable']),
      toBarId: Id.nullable(),
      returnPct: DecimalStr.nullable(),
    }),
  ),
});
export type OutcomeEndpoint = z.infer<typeof OutcomeEndpoint>;
export const OutcomesResponse = z.strictObject({
  requestId: Id,
  evaluationId: Id,
  snapshotId: Id,
  engineVersion: z.string().min(1).max(64),
  horizons: z.array(OutcomeHorizonSummary).max(5),
  endpoints: z.array(OutcomeEndpoint).max(1000),
  note: z.string().max(300),
});
export type OutcomesResponse = z.infer<typeof OutcomesResponse>;
