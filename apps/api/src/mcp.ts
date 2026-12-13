// MCP endpoint at /mcp: Streamable HTTP transport, stateless, plain JSON responses, JSON-RPC 2.0 (ADR-22).
// Tools are thin adapters over agentApi.ts and the engine; this file does no market arithmetic of its own.
import { Id, type Evidence, type Query } from '@trace/contracts';
import { ECHO_LIMITS, ENGINE_VERSION, evaluateSmaCross, findEchoes, isEligible, NEXT_CLOSE_FORMULA_ID, nextCloseBoundary } from '@trace/engine';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AGENT_DEFAULT_BARS,
  AGENT_MAX_BARS,
  agentBar,
  barsHash,
  DEFAULT_POLICY,
  describeLive,
  describeSnapshot,
  DISCLAIMER,
  freezeSeries,
  listLoadedSeries,
  parseIndicators,
  resolveSeries,
  SNAPSHOT_MAX_BARS,
  type SeriesSelector,
} from './agentApi.ts';
import { publicOriginFor } from './agentDocs.ts';
import { RateLimiter, type ShareGrant } from './auth.ts';
import { ApiError } from './errors.ts';
import type { Services } from './routes.ts';
import { agentView, clientName, ControlArgs, DrawArgs, type LiveLink, toActions, toDrawings, viewBars } from './live.ts';
import { cachedVerifications } from './verify.ts';

export const MCP_SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_DEFAULT_VERSION = '2025-06-18';
const MCP_REQUESTS_PER_MINUTE = 120;
const MAX_MATCHES = 50;

type JsonRpcId = string | number;
type Json = Record<string, unknown>;

const rpcResult = (id: JsonRpcId, result: unknown) => ({ jsonrpc: '2.0' as const, id, result });
const rpcError = (id: JsonRpcId | null, code: number, message: string) => ({ jsonrpc: '2.0' as const, id, error: { code, message } });

// JSON-RPC / MCP error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const SERVER_ERROR = -32000;

// ------------------------------------------------------------------------------------------------ tool inputs

const selectorProps = {
  seriesKey: { type: 'string', description: 'Series id from list_instruments. Takes precedence over symbol/interval.' },
  symbol: { type: 'string', description: 'Instrument symbol, e.g. "BTC/USD". Only series already loaded on the server are available.' },
  interval: { type: 'string', description: 'Bar interval, e.g. "1min".' },
} as const;

const Selector = {
  seriesKey: Id.optional(),
  symbol: z.string().min(1).max(64).optional(),
  interval: z.string().min(1).max(16).optional(),
};
const IndicatorsArg = z.union([z.string().max(200), z.array(z.string().max(40)).max(5)]).optional();

const DescribeArgs = z.strictObject({ ...Selector, bars: z.number().int().min(1).max(AGENT_MAX_BARS).optional(), indicators: IndicatorsArg });
const BarsArgs = z.strictObject({ ...Selector, limit: z.number().int().min(1).max(AGENT_MAX_BARS).optional(), beforeBarId: Id.optional() });
const CrossArgs = z.strictObject({
  ...Selector,
  period: z.number().int().min(2).max(500),
  direction: z.enum(['up', 'down']).optional(),
  bars: z.number().int().min(1).max(AGENT_MAX_BARS).optional(),
});
const NextCloseArgs = z.strictObject({ ...Selector, period: z.number().int().min(2).max(500).optional() });
const ReadSnapshotArgs = z.strictObject({ includeBars: z.boolean().optional(), bars: z.number().int().min(1).max(SNAPSHOT_MAX_BARS).optional(), indicators: IndicatorsArg });
const ReadEvidenceArgs = z.strictObject({ evidenceId: Id });

interface ToolContext {
  s: Services;
  origin: string;
  grant: ShareGrant | null;
  /** The person's live chart when the agent connected with ?live=<token> (Agent Pen). */
  live: LiveLink | null;
  client: string;
}

interface ToolOutput {
  text: string;
  structured: Json;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  share: boolean;
  /** Offered only on a live link (Agent Pen); readOnly false when it changes the person's chart. */
  live?: { readOnly: boolean };
  run: (args: unknown, ctx: ToolContext) => ToolOutput;
}

function parseArgs<T extends z.ZodType>(schema: T, args: unknown): z.infer<T> {
  const r = schema.safeParse(args ?? {});
  if (!r.success) {
    const detail = r.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; ');
    throw new ApiError('INVALID_REQUEST', `Invalid arguments. ${detail}`);
  }
  return r.data;
}

const selector = (a: SeriesSelector): SeriesSelector => ({ seriesKey: a.seriesKey, symbol: a.symbol, interval: a.interval });

// ------------------------------------------------------------------------------------------------ tools

const listInstruments: ToolDef = {
  name: 'list_instruments',
  title: 'List loaded series',
  description: 'Lists the series this Trace server is streaming right now (symbol, interval, seriesKey, provider, live or synthetic). Use a seriesKey from here in the other tools.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  share: false,
  run: (args, { s, origin }) => {
    parseArgs(z.strictObject({}), args);
    const items = listLoadedSeries(s.market, origin);
    const text = items.length
      ? items.map((i) => `${i.symbol} · ${i.interval} · ${i.synthetic ? 'synthetic (not market data)' : i.provider} · ${i.barCount} bars · seriesKey ${i.seriesKey}`).join('\n')
      : 'No series are loaded right now.';
    return { text, structured: { instruments: items } };
  },
};

const describeChartTool: ToolDef = {
  name: 'describe_chart',
  title: 'Describe a live chart',
  description:
    'Freezes the live chart buffer at one data revision and returns bars, indicator series, engine facts (with a citable ledger) and a plain-language summary. All prices are exact decimal strings. Facts only, not advice.',
  inputSchema: {
    type: 'object',
    properties: {
      ...selectorProps,
      bars: { type: 'integer', minimum: 1, maximum: AGENT_MAX_BARS, default: AGENT_DEFAULT_BARS, description: 'How many of the most recent bars.' },
      indicators: { type: 'string', description: 'Comma list of up to 5: sma:N, ema:N, rsi:N, bb:N:k. Default "sma:20,rsi:14".' },
    },
    additionalProperties: false,
  },
  share: false,
  run: (args, { s, origin }) => {
    const a = parseArgs(DescribeArgs, args);
    const d = describeLive(s.market, resolveSeries(s.market, selector(a)), { bars: a.bars ?? AGENT_DEFAULT_BARS, indicators: parseIndicators(a.indicators), gate: s.engineGate }, origin);
    return { text: `${d.summary}\n\nseriesKey ${d.seriesKey} · dataRevision ${d.dataRevision} · contentHash ${d.contentHash}`, structured: d as unknown as Json };
  },
};

const getBars: ToolDef = {
  name: 'get_bars',
  title: 'Get OHLCV bars',
  description: 'Returns up to 200 bars of a loaded series, newest last, frozen at one data revision. Page back in time with beforeBarId (the id of the oldest bar you have).',
  inputSchema: {
    type: 'object',
    properties: {
      ...selectorProps,
      limit: { type: 'integer', minimum: 1, maximum: AGENT_MAX_BARS, default: AGENT_DEFAULT_BARS },
      beforeBarId: { type: 'string', description: 'Return bars strictly older than this bar id.' },
    },
    additionalProperties: false,
  },
  share: false,
  run: (args, { s }) => {
    const a = parseArgs(BarsArgs, args);
    const frozen = freezeSeries(s.market, resolveSeries(s.market, selector(a)));
    let end = frozen.bars.length;
    if (a.beforeBarId) {
      const at = frozen.bars.findIndex((b) => b.id === a.beforeBarId);
      if (at < 0) throw new ApiError('NOT_FOUND', 'beforeBarId is not in the retained history of this series.');
      end = at;
    }
    const start = Math.max(0, end - (a.limit ?? AGENT_DEFAULT_BARS));
    const bars = frozen.bars.slice(start, end).map(agentBar);
    const contentHash = barsHash(frozen.identity.seriesKey, frozen.dataRevision, bars);
    const first = bars[0];
    const last = bars[bars.length - 1];
    const structured = {
      seriesKey: frozen.identity.seriesKey,
      symbol: frozen.identity.symbol,
      interval: frozen.identity.interval,
      source: frozen.source,
      asOf: frozen.frozenAt,
      dataRevision: frozen.dataRevision,
      contentHash,
      bars,
      nextBeforeBarId: start > 0 && first ? first.id : null,
    };
    const text = bars.length
      ? `${bars.length} ${frozen.identity.symbol} ${frozen.identity.interval} bars from ${first!.time} to ${last!.time}${frozen.source.synthetic ? ' (synthetic, not market data)' : ''}. Last close ${last!.close} (${last!.phase}). dataRevision ${frozen.dataRevision}, contentHash ${contentHash}.`
      : `No bars available for ${frozen.identity.symbol} ${frozen.identity.interval} yet.`;
    return { text, structured };
  },
};

const EchoArgs = z.strictObject({
  ...Selector,
  window: z.number().int().min(ECHO_LIMITS.minWindow).max(ECHO_LIMITS.maxWindow).optional(),
  horizon: z.number().int().min(ECHO_LIMITS.minHorizon).max(ECHO_LIMITS.maxHorizon).optional(),
});

const findEchoesTool: ToolDef = {
  name: 'find_echoes',
  title: 'Find echoes (historical analogs)',
  description:
    'Finds the past windows of a loaded series whose shape (z-normalised log returns, Pearson correlation) is closest to the latest `window` settled bars, and what the next `horizon` bars did after each, as exact decimal returns and close/close ratios. Non-overlapping; never reuses the latest window. History, not a forecast.',
  inputSchema: {
    type: 'object',
    properties: {
      ...selectorProps,
      window: { type: 'integer', minimum: ECHO_LIMITS.minWindow, maximum: ECHO_LIMITS.maxWindow, default: 30, description: 'Bars in the shape being matched.' },
      horizon: { type: 'integer', minimum: ECHO_LIMITS.minHorizon, maximum: ECHO_LIMITS.maxHorizon, default: 20, description: 'Bars after each echo to report.' },
    },
    additionalProperties: false,
  },
  share: false,
  run: (args, { s }) => {
    const a = parseArgs(EchoArgs, args);
    const frozen = freezeSeries(s.market, resolveSeries(s.market, selector(a)));
    let end = frozen.bars.length;
    while (end > 0 && frozen.bars[end - 1]!.quality.phase === 'forming') end--;
    const r = findEchoes(frozen.bars.slice(0, end), { window: a.window ?? 30, horizon: a.horizon ?? 20 });
    const name = `${frozen.identity.symbol} ${frozen.identity.interval}`;
    const structured = { seriesKey: frozen.identity.seriesKey, symbol: frozen.identity.symbol, interval: frozen.identity.interval, source: frozen.source, asOf: frozen.frozenAt, dataRevision: frozen.dataRevision, ...r, disclaimer: 'History, not a forecast.' };
    const text =
      r.status === 'complete'
        ? [
            `Echoes of the latest ${r.window} ${name} bars (${r.queryFromBarId} to ${r.queryToBarId}${frozen.source.synthetic ? ', synthetic data' : ''}); over the next ${r.horizon} bars, ${r.up} rose and ${r.down} fell. History, not a forecast.`,
            ...r.echoes.map((e, k) => `${k + 1}. ${e.fromBarId} to ${e.toBarId}: similarity ${e.similarity}; next ${r.horizon} bars ${e.returnPct}%.`),
          ].join('\n')
        : `Not enough settled ${name} bars for echoes (window ${r.window}, horizon ${r.horizon} need ${2 * r.window + r.horizon + 2}).`;
    return { text, structured };
  },
};

const evaluateCross: ToolDef = {
  name: 'evaluate_sma_cross',
  title: 'Evaluate an SMA cross rule',
  description:
    'Runs the Trace engine SMA-cross rule over the most recent bars of a loaded series (frozen copy, nothing stored). Up at bar t: C[t-1] <= SMA[t-1] and C[t] > SMA[t]. Only ended, provider-reconciled bars are evaluated; others are insufficient_data, never false. Returns matches with exact operands.',
  inputSchema: {
    type: 'object',
    properties: {
      ...selectorProps,
      period: { type: 'integer', minimum: 2, maximum: 500, description: 'SMA period N.' },
      direction: { type: 'string', enum: ['up', 'down'], default: 'up' },
      bars: { type: 'integer', minimum: 1, maximum: AGENT_MAX_BARS, default: AGENT_MAX_BARS, description: 'How many of the most recent bars to evaluate as endpoints (earlier bars are used as warm-up).' },
    },
    required: ['period'],
    additionalProperties: false,
  },
  share: false,
  run: (args, { s }) => {
    const a = parseArgs(CrossArgs, args);
    const frozen = freezeSeries(s.market, resolveSeries(s.market, selector(a)));
    const n = frozen.bars.length;
    const endpoints = Math.min(a.bars ?? AGENT_MAX_BARS, n);
    const scope = { fromIndex: n - endpoints, toIndex: n - 1 };
    const query = { kind: 'sma_cross', period: a.period, direction: a.direction ?? 'up' } as const satisfies Query;
    const res = s.engineGate.run(() => evaluateSmaCross({ bars: frozen.bars, query, scope, policy: DEFAULT_POLICY, unit: frozen.identity.currency }));
    const inputBars = frozen.bars.slice(Math.max(0, scope.fromIndex - a.period)).map(agentBar);
    const time = (i: number) => agentBar(frozen.bars[i]!).time;
    const matches = res.endpoints
      .filter((e) => e.status === 'match')
      .reverse()
      .slice(0, MAX_MATCHES)
      .map((e) => ({ barId: e.endpointBarId, time: time(e.endpointIndex), operands: e.operands, formulaId: e.formulaId, inputFromBarId: e.inputBarIds[0] ?? null, inputToBarId: e.inputBarIds[e.inputBarIds.length - 1] ?? null }));
    const latest = [...res.endpoints].reverse().find((e) => e.status === 'match' || e.status === 'no_match');
    const newest = res.endpoints[res.endpoints.length - 1];
    const structured = {
      seriesKey: frozen.identity.seriesKey,
      symbol: frozen.identity.symbol,
      interval: frozen.identity.interval,
      source: frozen.source,
      asOf: frozen.frozenAt,
      dataRevision: frozen.dataRevision,
      contentHash: barsHash(frozen.identity.seriesKey, frozen.dataRevision, inputBars),
      contentHashCovers: { fromBarId: inputBars[0]?.id ?? null, toBarId: inputBars[inputBars.length - 1]?.id ?? null, bars: inputBars.length },
      engineVersion: ENGINE_VERSION,
      query,
      policy: DEFAULT_POLICY,
      scope: { fromBarId: frozen.bars[scope.fromIndex]?.id ?? null, toBarId: frozen.bars[scope.toIndex]?.id ?? null, endpoints },
      status: res.status,
      summary: res.summary,
      reasons: res.reasons,
      matches,
      matchesTruncated: res.summary.matches > MAX_MATCHES,
      latestEvaluated: latest ? { barId: latest.endpointBarId, time: time(latest.endpointIndex), status: latest.status, operands: latest.operands } : null,
      newestEndpoint: newest ? { barId: newest.endpointBarId, status: newest.status, reasons: newest.reasons } : null,
      persisted: false,
      note: 'Computed on a frozen copy of the live buffer and not stored. Capture a snapshot in the app for a citable, saved evaluation.',
      disclaimer: DISCLAIMER,
    };
    const dir = query.direction === 'up' ? 'upward' : 'downward';
    const m = matches[0];
    const lines = [
      `${frozen.identity.symbol} ${frozen.identity.interval}${frozen.source.synthetic ? ' (synthetic, not market data)' : ''}: ${dir} SMA${a.period} cross over the last ${endpoints} bars → ${res.status}.`,
      `${res.summary.matches} match, ${res.summary.noMatch} no_match, ${res.summary.insufficient} insufficient_data, ${res.summary.unavailable} unavailable.`,
    ];
    if (m) {
      const op = Object.fromEntries(m.operands.map((o) => [o.name, o.value]));
      lines.push(
        `Most recent match at ${m.time} (bar ${m.barId}): previous close ${op.previousClose} ${query.direction === 'up' ? '<=' : '>='} previous SMA ${op.previousSma}; close ${op.currentClose} ${query.direction === 'up' ? '>' : '<'} SMA ${op.currentSma}.`,
      );
    }
    if (newest && newest.status === 'insufficient_data') lines.push(`The newest bar (${newest.endpointBarId}) is not evaluated yet: ${newest.reasons.join(', ') || 'insufficient data'}.`);
    lines.push(`dataRevision ${frozen.dataRevision} · contentHash ${structured.contentHash}. Not stored.`);
    return { text: lines.join('\n'), structured };
  },
};

const nextCloseThreshold: ToolDef = {
  name: 'next_close_threshold',
  title: 'Next-close SMA threshold',
  description:
    'For the next bar to complete after the last settled bar: the close above which it would sit strictly above SMA N (boundary = sum of the last N-1 settled closes / (N-1)), and whether that would be a new upward cross. A hypothetical threshold, not a prediction.',
  inputSchema: {
    type: 'object',
    properties: { ...selectorProps, period: { type: 'integer', minimum: 2, maximum: 500, default: 20, description: 'SMA period N.' } },
    additionalProperties: false,
  },
  share: false,
  run: (args, { s }) => {
    const a = parseArgs(NextCloseArgs, args);
    const period = a.period ?? 20;
    const frozen = freezeSeries(s.market, resolveSeries(s.market, selector(a)));
    let anchor = -1;
    for (let i = frozen.bars.length - 1; i >= 0; i--) {
      if (isEligible(frozen.bars[i]!, DEFAULT_POLICY)) {
        anchor = i;
        break;
      }
    }
    const base = {
      seriesKey: frozen.identity.seriesKey,
      symbol: frozen.identity.symbol,
      interval: frozen.identity.interval,
      source: frozen.source,
      asOf: frozen.frozenAt,
      dataRevision: frozen.dataRevision,
      engineVersion: ENGINE_VERSION,
      formulaId: NEXT_CLOSE_FORMULA_ID,
      hypothetical: true,
      disclaimer: DISCLAIMER,
    };
    if (anchor < 0) {
      const structured = { ...base, status: 'insufficient_data', period, anchorBarId: null, boundary: null, reasons: ['NO_SETTLED_BAR'] };
      return { text: `${frozen.identity.symbol} ${frozen.identity.interval}: no ended, provider-reconciled bar yet, so no threshold (insufficient_data).`, structured };
    }
    const b = nextCloseBoundary({ bars: frozen.bars, anchorIndex: anchor, period, gapPolicy: DEFAULT_POLICY.gapPolicy });
    const byId = new Map(frozen.bars.map((bar) => [bar.id, bar]));
    const inputBars = b.inputBarIds.map((id) => byId.get(id)).filter((bar) => bar !== undefined).map(agentBar);
    const structured = {
      ...base,
      status: b.status,
      period,
      anchorBarId: b.anchorBarId,
      anchorTime: agentBar(frozen.bars[anchor]!).time,
      anchorClose: b.previousClose,
      anchorSma: b.previousSma,
      priorPosition: b.priorPosition,
      precedingSum: b.precedingSum,
      boundary: b.boundary,
      newUpwardCrossPossible: b.priorPosition === 'below' || b.priorPosition === 'at' ? true : b.priorPosition === 'above' ? false : b.priorPosition,
      reasons: b.reasons,
      inputBarIds: b.inputBarIds,
      contentHash: barsHash(frozen.identity.seriesKey, frozen.dataRevision, inputBars),
    };
    const head = `${frozen.identity.symbol} ${frozen.identity.interval}${frozen.source.synthetic ? ' (synthetic, not market data)' : ''}, anchored at the last settled bar ${b.anchorBarId} (${structured.anchorTime}):`;
    const text =
      b.status === 'available' && b.boundary !== null
        ? `${head} the next completed close sits strictly above SMA${period} exactly when it is greater than ${b.boundary}. Prior position vs SMA${period}: ${b.priorPosition}${b.priorPosition === 'below' || b.priorPosition === 'at' ? ', so such a close would be a new upward cross' : ''}. Hypothetical threshold, not a prediction.`
        : `${head} threshold ${b.status} (${b.reasons.join(', ') || 'no reason given'}).`;
    return { text, structured };
  },
};

// Share-token tools: read-only views of one frozen snapshot.
function requireGrant(ctx: ToolContext): ShareGrant {
  if (!ctx.grant) throw new ApiError('AUTH_REQUIRED', 'This tool needs a share token (Authorization: Bearer tsh_…).');
  return ctx.grant;
}

interface EvaluationRow {
  id: string;
  operation: string;
  status: string;
  request_json: string;
  response_json: string;
  created_at: string;
}

function snapshotEvaluations(ctx: ToolContext, grant: ShareGrant) {
  const rows = ctx.s.db
    .prepare('SELECT id, operation, status, request_json, response_json, created_at FROM evaluations WHERE primary_snapshot_id = ? AND owner_session_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(grant.snapshotId, grant.ownerSessionId) as EvaluationRow[];
  return rows
    .filter((r) => ctx.s.sessions.shareAllows(grant, { kind: 'evaluation', id: r.id }))
    .map((r) => {
      const request = JSON.parse(r.request_json) as Record<string, unknown>;
      const response = JSON.parse(r.response_json) as { summary?: unknown; matchIds?: string[]; evidenceIds?: string[]; queryHash?: string; reasons?: string[]; scenario?: unknown };
      // A rule evaluation stores its matches as matchIds; a next_close scenario stores its one evidence record as
      // evidenceIds and its flat operation (no `query`) as the request.
      const scenario = r.operation === 'next_close';
      const ids = (scenario ? response.evidenceIds : response.matchIds) ?? [];
      const common = {
        evaluationId: r.id,
        operation: r.operation,
        status: r.status,
        query: scenario ? null : (request.query ?? null),
        queryHash: response.queryHash ?? null,
        summary: response.summary ?? null,
        reasons: response.reasons ?? [],
        evidenceIds: ids.slice(0, 20),
        evidenceCount: ids.length,
        createdAt: r.created_at,
      };
      if (!scenario) return common;
      return {
        ...common,
        request: { anchorBarId: request.anchorBarId ?? null, period: request.period ?? null, assumedNextClose: request.assumedNextClose ?? null, gapPolicy: request.gapPolicy ?? null },
        scenario: response.scenario ?? null,
        hypothetical: true,
      };
    });
}

/** One line per stored evaluation for the read_snapshot text. */
function evaluationLine(e: ReturnType<typeof snapshotEvaluations>[number]): string {
  if ('scenario' in e) {
    const sc = e.scenario as { assumedNextClose?: string; period?: number; positionVsSma?: string } | null;
    const what = sc ? `next-close scenario: assumed close ${sc.assumedNextClose} vs SMA${sc.period} → ${sc.positionVsSma}, hypothetical` : 'next-close scenario, hypothetical';
    return `${e.evaluationId} (${what}; ${e.status}, ${e.evidenceCount} evidence)`;
  }
  return `${e.evaluationId} (${e.status}, ${e.evidenceCount} evidence)`;
}

const readSnapshot: ToolDef = {
  name: 'read_snapshot',
  title: 'Read the shared snapshot',
  description: 'Describes the frozen snapshot this share token grants (engine facts, summary, content hash) and lists its stored evaluations with evidence ids.',
  inputSchema: {
    type: 'object',
    properties: {
      includeBars: { type: 'boolean', default: false, description: 'Include every bar and indicator series (up to 5000 bars).' },
      bars: { type: 'integer', minimum: 1, maximum: SNAPSHOT_MAX_BARS, description: 'Describe only the most recent N snapshot bars (default: all of them).' },
      indicators: { type: 'string', description: 'Comma list of up to 5: sma:N, ema:N, rsi:N, bb:N:k.' },
    },
    additionalProperties: false,
  },
  share: true,
  run: (args, ctx) => {
    const a = parseArgs(ReadSnapshotArgs, args);
    const grant = requireGrant(ctx);
    const frozen = ctx.s.snapshots.load(grant.ownerSessionId, grant.snapshotId);
    const bars = Math.min(a.bars ?? frozen.bars.length, frozen.bars.length) || 1;
    const d = describeSnapshot(ctx.s.market, frozen, { bars, indicators: parseIndicators(a.indicators), compact: !a.includeBars, gate: ctx.s.engineGate }, ctx.origin);
    const evaluations = snapshotEvaluations(ctx, grant);
    const verifications = cachedVerifications(grant.snapshotId);
    const text = [
      d.summary,
      '',
      `Snapshot ${grant.snapshotId} captured ${d.snapshot?.capturedAt ?? ''} · content hash ${d.snapshot?.contentHash ?? ''} · share expires ${grant.expiresAt}.`,
      evaluations.length ? `Stored evaluations: ${evaluations.map(evaluationLine).join('; ')}.` : 'No stored evaluations.',
    ].join('\n');
    return { text, structured: { ...(d as unknown as Json), evaluations, verifications, shareExpiresAt: grant.expiresAt } };
  },
};

const readEvidence: ToolDef = {
  name: 'read_evidence',
  title: 'Read one evidence record',
  description: 'Returns one immutable evidence record (status, input bar ids, exact operands, formula) from the shared snapshot.',
  inputSchema: { type: 'object', properties: { evidenceId: { type: 'string' } }, required: ['evidenceId'], additionalProperties: false },
  share: true,
  run: (args, ctx) => {
    const a = parseArgs(ReadEvidenceArgs, args);
    const grant = requireGrant(ctx);
    if (!ctx.s.sessions.shareAllows(grant, { kind: 'evidence', id: a.evidenceId })) throw new ApiError('NOT_FOUND', 'Evidence not found in this shared snapshot.');
    const evidence: Evidence = ctx.s.evaluations.evidence(grant.ownerSessionId, a.evidenceId);
    const ops = evidence.operands.map((o) => `${o.name} ${o.value} ${o.unit}`).join(', ');
    const text = `Evidence ${evidence.id}: ${evidence.status} (${evidence.formulaId}) over ${evidence.inputBarIds.length} bars ending ${evidence.inputBarIds[evidence.inputBarIds.length - 1] ?? 'n/a'}. Operands: ${ops || 'none'}.`;
    return { text, structured: { evidence, verifications: cachedVerifications(grant.snapshotId) } };
  },
};

// ------------------------------------------------------------------------------------------------ Agent Pen (live link)

const liveOf = (ctx: ToolContext): LiveLink => {
  if (!ctx.live) throw new ApiError('AUTH_REQUIRED', 'This tool needs a live link: connect with the URL from Trace\'s Agent tab (…/mcp?live=…).');
  return ctx.live;
};
const drawingProps = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['line', 'zone', 'trend', 'circle', 'box', 'arrow', 'highlight', 'text', 'path'] },
    bar: { type: 'string', description: 'Candle: an id from get_view, "last", "last-N", or "last+N" (N candles into the future, for projections).' },
    toBar: { type: 'string', description: 'Second candle for trend, circle (a span), box and highlight.' },
    price: { type: ['string', 'number'], description: 'Price for line, text, arrow tip, trend start.' },
    toPrice: { type: ['string', 'number'], description: 'Trend end price.' },
    low: { type: ['string', 'number'], description: 'Zone or box bottom (a box without low/high fits the candles).' },
    high: { type: ['string', 'number'], description: 'Zone or box top.' },
    direction: { type: 'string', enum: ['up', 'down'], description: 'Arrow direction.' },
    points: { type: 'array', items: { type: 'object', properties: { bar: { type: 'string' }, price: { type: ['string', 'number'] } }, required: ['bar', 'price'] }, description: 'Path points (2 to 12), e.g. from "last" into "last+10".' },
    label: { type: 'string', description: 'One to four words shown on the chart.' },
    tone: { type: 'string', enum: ['support', 'resistance', 'level', 'bull', 'bear', 'note'] },
  },
  required: ['kind'],
  additionalProperties: false,
};

const getView: ToolDef = {
  name: 'get_view',
  title: "See the person's chart",
  description:
    "What the person is looking at in Trace right now: symbol, timeframe, the candles on screen (ids and exact OHLC), their own drawings in words, indicators, alerts, echoes, and marks already drawn. Call it first, and again after control_chart to see the result.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  share: false,
  live: { readOnly: true },
  run: (args, ctx) => {
    parseArgs(z.strictObject({}), args);
    const l = liveOf(ctx);
    const out = agentView(ctx.s, l);
    ctx.s.live.record(l, { client: ctx.client, tool: 'get_view', summary: 'Looked at your chart' });
    return out;
  },
};

const draw: ToolDef = {
  name: 'draw',
  title: "Draw on the person's chart",
  description:
    "Draws on the person's live chart, labelled as yours (Agent): line, zone, trend, circle (one candle or a span; the ring fits the candles), box, arrow, highlight, text, path (projections may reach into the future with last+N). Up to 8 per call; set clear to remove earlier marks first. Mark what you talk about, keep labels short.",
  inputSchema: { type: 'object', properties: { drawings: { type: 'array', items: drawingProps, minItems: 1, maxItems: 8 }, clear: { type: 'boolean' } }, required: ['drawings'], additionalProperties: false },
  share: false,
  live: { readOnly: false },
  run: (args, ctx) => {
    const l = liveOf(ctx);
    const a = parseArgs(DrawArgs, args);
    const drawings = toDrawings(a.drawings, viewBars(ctx.s, l));
    const connected = l.listeners.size > 0;
    ctx.s.live.emit(l, { type: 'draw', drawings, clear: a.clear === true, by: ctx.client });
    const what = drawings.map((d) => `${d.kind} "${d.label}"`).join(', ');
    ctx.s.live.record(l, { client: ctx.client, tool: 'draw', summary: `Drew ${what}${a.clear ? ' (cleared first)' : ''}` });
    return {
      text: connected ? `Drawn on the person's ${l.view!.symbol} ${l.view!.interval} chart: ${what}.` : `Sent, but the person's tab is not connected right now, so nothing appeared. Ask them to open Trace.`,
      structured: { delivered: connected, drawings },
    };
  },
};

const clearDrawingsTool: ToolDef = {
  name: 'clear_drawings',
  title: 'Clear marks',
  description: "Removes the marks drawn by you and by Trace's analyst from the person's chart (their own drawings stay).",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  share: false,
  live: { readOnly: false },
  run: (args, ctx) => {
    parseArgs(z.strictObject({}), args);
    const l = liveOf(ctx);
    ctx.s.live.emit(l, { type: 'draw', drawings: [], clear: true, by: ctx.client });
    ctx.s.live.record(l, { client: ctx.client, tool: 'clear_drawings', summary: 'Cleared the marks' });
    return { text: l.listeners.size > 0 ? 'Cleared.' : "Sent, but the person's tab is not connected right now.", structured: { delivered: l.listeners.size > 0 } };
  },
};

const controlChart: ToolDef = {
  name: 'control_chart',
  title: "Change the person's chart",
  description:
    "Asks the person's Trace to change their chart: switch series ({kind:'series', symbol?, interval?: 1min|5min|15min|1h|1day}), add or remove an indicator ({kind:'indicator', op, indicator: sma|ema|bbands|rsi|volume, period?}), zoom ({kind:'zoom', to: latest|all|bars|bar, bars?, bar?}), set a price alert ({kind:'alert', price, label?}), scan for SMA crossings ({kind:'scan', direction?, period?}) or show echoes ({kind:'echoes', window?, horizon?}). Up to 4 per call. Their browser checks each one; call get_view to see what was applied.",
  inputSchema: {
    type: 'object',
    properties: { actions: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', properties: { kind: { type: 'string', enum: ['series', 'indicator', 'zoom', 'alert', 'scan', 'echoes'] } }, required: ['kind'] } } },
    required: ['actions'],
    additionalProperties: false,
  },
  share: false,
  live: { readOnly: false },
  run: (args, ctx) => {
    const l = liveOf(ctx);
    const a = parseArgs(ControlArgs, args);
    const actions = toActions(a.actions, viewBars(ctx.s, l));
    const connected = l.listeners.size > 0;
    ctx.s.live.emit(l, { type: 'actions', actions, by: ctx.client });
    ctx.s.live.record(l, { client: ctx.client, tool: 'control_chart', summary: `Asked for ${actions.map((x) => x.kind).join(', ')}` });
    return {
      text: connected ? `Sent ${actions.length} change${actions.length === 1 ? '' : 's'} to the person's chart. Call get_view in a moment to see what was applied.` : "Sent, but the person's tab is not connected right now.",
      structured: { delivered: connected, actions },
    };
  },
};

const TOOLS: readonly ToolDef[] = [listInstruments, describeChartTool, getBars, evaluateCross, findEchoesTool, nextCloseThreshold, readSnapshot, readEvidence, getView, draw, clearDrawingsTool, controlChart];

export function toolsFor(grant: ShareGrant | null, live: LiveLink | null = null): ToolDef[] {
  return TOOLS.filter((t) => (t.live ? live !== null : !t.share || grant !== null));
}

// ------------------------------------------------------------------------------------------------ JSON-RPC

function callTool(params: unknown, ctx: ToolContext, log: FastifyRequest['log']): { ok: true; result: Json } | { ok: false; code: number; message: string } {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
  if (typeof p.name !== 'string') return { ok: false, code: INVALID_PARAMS, message: 'tools/call needs params.name.' };
  const tool = toolsFor(ctx.grant, ctx.live).find((t) => t.name === p.name);
  if (!tool) return { ok: false, code: INVALID_PARAMS, message: `Unknown tool: ${p.name.slice(0, 64)}` };
  try {
    const out = tool.run(p.arguments, ctx);
    return { ok: true, result: { content: [{ type: 'text', text: out.text }, { type: 'text', text: JSON.stringify(out.structured) }], structuredContent: out.structured, isError: false } };
  } catch (err) {
    // Tool failures are results the model can read and correct, not protocol errors.
    const message = err instanceof ApiError ? `${err.code}: ${err.message}` : 'INTERNAL: the tool failed on our side.';
    if (!(err instanceof ApiError)) log.error({ err, tool: tool.name }, 'mcp tool failed');
    return { ok: true, result: { content: [{ type: 'text', text: message }], isError: true } };
  }
}

function initializeResult(params: unknown, version: string, live = false) {
  const requested = (params as { protocolVersion?: unknown } | null)?.protocolVersion;
  const protocolVersion = (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(String(requested)) ? String(requested) : MCP_DEFAULT_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'trace', title: 'Trace', version },
    instructions:
      (live
        ? "You are connected to a person's live Trace chart (Agent Pen). Call get_view first to see exactly what they see, then draw to mark what you talk about and control_chart to change their chart when they ask. Their drawings are described in words with candle ids. "
        : '') +
      'Trace serves market charts computed by a deterministic engine. Start with list_instruments, then describe_chart. Prices are exact decimal strings; quote them verbatim. Statuses are match, no_match, insufficient_data or unavailable: insufficient_data means "not evaluated" and is never false. Cite dataRevision and contentHash. Synthetic series are not market data. Facts only, never investment advice.',
  };
}

function liveTokenOf(req: FastifyRequest): string | null {
  const q = (req.query as { live?: unknown } | null)?.live;
  const h = req.headers['x-trace-live'];
  const t = typeof q === 'string' && q ? q : typeof h === 'string' && h ? h : null;
  return t ? t.slice(0, 200) : null;
}

function isJsonRpcId(v: unknown): v is JsonRpcId {
  return (typeof v === 'string' && v.length <= 256) || (typeof v === 'number' && Number.isFinite(v));
}

export function registerMcp(app: FastifyInstance, s: Services): void {
  const limiter = new RateLimiter(MCP_REQUESTS_PER_MINUTE, 60_000);

  // Body parse failures arrive here before the handler: answer them as JSON-RPC errors, not REST errors.
  const parseErrorHandler = (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof ApiError) return reply.code(err.status).send(rpcError(null, SERVER_ERROR, err.message));
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) {
      req.log.error({ err }, 'mcp request failed');
      return reply.code(500).send(rpcError(null, SERVER_ERROR, 'Internal error.'));
    }
    return reply.code(status === 413 ? 413 : 400).send(rpcError(null, PARSE_ERROR, status === 413 ? 'Request body too large.' : 'Parse error: the body is not valid JSON.'));
  };

  app.post('/mcp', { errorHandler: parseErrorHandler }, async (req, reply) => {
    if (req.headers.origin && !s.config.allowedOrigins.has(req.headers.origin)) {
      return reply.code(403).send(rpcError(null, SERVER_ERROR, 'Origin not allowed.'));
    }
    if (!limiter.take(req.ip)) {
      return reply.code(429).header('Retry-After', '60').send(rpcError(null, SERVER_ERROR, `Rate limited: at most ${MCP_REQUESTS_PER_MINUTE} requests per minute per address.`));
    }
    const pv = req.headers['mcp-protocol-version'];
    if (typeof pv === 'string' && !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(pv)) {
      return reply.code(400).send(rpcError(null, INVALID_REQUEST, `Unsupported MCP-Protocol-Version "${pv.slice(0, 32)}". Supported: ${MCP_SUPPORTED_VERSIONS.join(', ')}.`));
    }
    const body = req.body as unknown;
    if (Array.isArray(body)) return reply.code(400).send(rpcError(null, INVALID_REQUEST, 'Batch requests are not supported; send one JSON-RPC message per request.'));
    if (body === null || typeof body !== 'object') return reply.code(400).send(rpcError(null, INVALID_REQUEST, 'Invalid Request: expected a JSON-RPC 2.0 object.'));
    const msg = body as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    if (msg.jsonrpc !== '2.0') return reply.code(400).send(rpcError(isJsonRpcId(msg.id) ? msg.id : null, INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0".'));
    if (typeof msg.method !== 'string') {
      // A JSON-RPC response sent by the client (we never send requests, so there is nothing to correlate).
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) return reply.code(202).send();
      return reply.code(400).send(rpcError(isJsonRpcId(msg.id) ? msg.id : null, INVALID_REQUEST, 'Invalid Request: method is required.'));
    }
    if (msg.id === undefined) return reply.code(202).send(); // Notification (e.g. notifications/initialized): accepted, no body.
    if (!isJsonRpcId(msg.id)) return reply.code(400).send(rpcError(null, INVALID_REQUEST, 'Invalid Request: id must be a string or a number.'));
    const id = msg.id;

    let grant: ShareGrant | null;
    try {
      grant = s.sessions.resolveShare(req);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Invalid credential.';
      return reply.code(401).header('WWW-Authenticate', 'Bearer realm="trace", error="invalid_token"').send(rpcError(id, SERVER_ERROR, message));
    }
    // Agent Pen: ?live=<token> (or an X-Trace-Live header) opens the person's live chart. An unknown or ended link
    // is an error, not a silent fallback, so the agent knows to ask for a new one.
    const liveToken = liveTokenOf(req);
    const live = liveToken ? s.live.byAgentToken(liveToken) : null;
    if (liveToken && !live) {
      return reply.code(401).send(rpcError(id, SERVER_ERROR, 'This live link has ended or expired. Ask the person for a new one from Trace\'s Agent tab.'));
    }
    const ctx: ToolContext = { s, origin: publicOriginFor(req, s.config), grant, live, client: clientName(req) };

    switch (msg.method) {
      case 'initialize':
        return rpcResult(id, initializeResult(msg.params, s.config.version, live !== null));
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, {
          tools: toolsFor(grant, live).map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.live ? t.live.readOnly : true, openWorldHint: false } })),
        });
      case 'tools/call': {
        const r = callTool(msg.params, ctx, req.log);
        return r.ok ? rpcResult(id, r.result) : rpcError(id, r.code, r.message);
      }
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${msg.method.slice(0, 64)}`);
    }
  });

  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header('Allow', 'POST').send(rpcError(null, SERVER_ERROR, 'Method not allowed: this MCP endpoint is stateless and accepts POST only (no SSE stream, no sessions).'));
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  // No OAuth here: answer discovery probes with a plain 404 instead of the SPA's index.html.
  const noAuthServer = async (req: FastifyRequest, reply: FastifyReply) =>
    reply.code(404).send({ requestId: req.id, error: { code: 'NOT_FOUND', message: 'This server uses no OAuth. Public tools need no credential; shared snapshots use a share token.', retryable: false } });
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
    app.get(path, noAuthServer);
  }
}
