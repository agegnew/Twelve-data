// Public, read-only agent API over the same data the chart shows (ADR-22), plus the snapshot "describe" view.
// Every number comes from the engine on a frozen copy of a series buffer; nothing here calls a provider.
import { Id, Indicator, type Bar, type Policy, type SeriesIdentity, type Snapshot, type TransportState } from '@trace/contracts';
import {
  bollingerFactPrefix,
  bollingerSeries,
  canonicalJson,
  chartFactsText,
  D,
  describeChart,
  emaSeries,
  rsiSeries,
  smaSeries,
  type BollingerPoint,
  type ChartFacts,
} from '@trace/engine';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimiter, ReadLimits, type EngineGate } from './auth.ts';
import { llmsTxt, openApiDocument, publicOriginFor } from './agentDocs.ts';
import { ApiError, parseOr400 } from './errors.ts';
import { nowIso, sha256Hex } from './ids.ts';
import type { MarketRegistry } from './market/registry.ts';
import type { SeriesBuffer } from './market/seriesBuffer.ts';
import type { Services } from './routes.ts';

export const AGENT_MAX_BARS = 200;
export const AGENT_DEFAULT_BARS = 100;
export const SNAPSHOT_MAX_BARS = 5000;
const MAX_INDICATORS = 5;
/**
 * Per-request ceiling on describe work, in SMA-pass bar visits (see describeWork). The default description of a full
 * 5,000-bar snapshot (SMA 20, RSI 14) needs 110,020; so do two Bollinger bands more. Only the heaviest combinations,
 * such as four or five Bollinger or RSI series over thousands of bars, get 422 naming the bars that would fit.
 */
export const DESCRIBE_WORK_BUDGET = 250_000;
const MAX_EVENTS = 5;
export const PUBLIC_REQUESTS_PER_MINUTE = 60;
export const DEFAULT_POLICY: Policy = { barPolicy: 'ended_provider_reconciled', gapPolicy: 'require_covered_window' };
const DEFAULT_INDICATORS: Indicator[] = [
  { kind: 'sma', period: 20 },
  { kind: 'rsi', period: 14 },
];
export const DISCLAIMER = 'Facts computed by the Trace engine with exact decimals. Not a forecast or investment advice.';

// ------------------------------------------------------------------------------------------------ shapes

/** A bar as agents see it. `time` is the opening instant (ISO, UTC) or a session date (YYYY-MM-DD), never converted. */
export interface AgentBar {
  id: string;
  time: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string | null;
  phase: Bar['quality']['phase'];
}

export interface IndicatorOutput {
  kind: Indicator['kind'];
  params: { period: number; k?: string };
  last: string | BollingerPoint | null;
  /** One entry per returned bar; null during warm-up or where an input price is invalid. */
  series: Array<string | BollingerPoint | null>;
}

export interface ChartSource {
  provider: string;
  providerLabel: string;
  mode: 'live' | 'synthetic' | 'snapshot';
  /** True for the generated DEMO/USD series: not market data. */
  synthetic: boolean;
  transport: TransportState | null;
  detail: string | null;
  lastObservedAt: string | null;
  ageSeconds: number | null;
  capturedAt?: string;
}

export interface ChartDescription {
  instrument: { symbol: string; name: string; assetType: string; currency: string; venue: string | null };
  interval: string;
  seriesKey: string;
  source: ChartSource;
  asOf: string;
  dataRevision: string;
  /** sha256 hex of canonicalJson({seriesKey, dataRevision, bars}) over the bars exactly as returned. */
  contentHash: string;
  barCount: number;
  /** Omitted in compact mode. */
  bars?: AgentBar[];
  indicators: Record<string, IndicatorOutput | Omit<IndicatorOutput, 'series'>>;
  facts: ChartFacts;
  summary: string;
  snapshot?: {
    id: string;
    contentHash: string;
    capturedAt: string;
    cutoffAt: string | null;
    barCount: number;
    dataRevision: string;
    engineVersion: string;
    policy: Policy;
  };
  links: { self: string; text: string; openapi: string; llms: string; mcp: string };
  disclaimer: string;
}

// ------------------------------------------------------------------------------------------------ helpers

export function agentBar(b: Bar): AgentBar {
  return {
    id: b.id,
    time: b.time.kind === 'instant' ? b.time.timestamp : b.time.date,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    phase: b.quality.phase,
  };
}

/** Hash of exactly the returned bars plus their series identity and revision, reproducible by any client. */
export function barsHash(seriesKey: string, dataRevision: string, bars: readonly AgentBar[]): string {
  return sha256Hex(canonicalJson({ seriesKey, dataRevision, bars }));
}

export function isSynthetic(identity: SeriesIdentity): boolean {
  return identity.provider === 'synthetic_fixture' || identity.assetType === 'synthetic';
}

function providerLabel(identity: SeriesIdentity): string {
  if (identity.provider === 'twelve_data') return 'Twelve Data';
  if (isSynthetic(identity)) return 'Synthetic demo feed';
  return identity.provider;
}

/**
 * Key of an indicator in `indicators`: sma20, ema50, rsi14, and for Bollinger bands the engine's fact prefix (bb20 for
 * k = 2, bb20k2.5 otherwise), so a series key and its facts.ledger ids (bb20.upper, bb20k2.5.mid, …) always agree.
 */
export function indicatorKey(ind: Indicator): string {
  return ind.kind === 'bbands' ? bollingerFactPrefix(ind.period, ind.k) : `${ind.kind}${ind.period}`;
}

export function indicatorToken(ind: Indicator): string {
  return ind.kind === 'bbands' ? `bb:${ind.period}:${ind.k}` : `${ind.kind}:${ind.period}`;
}

const TOKEN_RE = /^(sma|ema|rsi|bb|bbands):([0-9]{1,4})(?::([0-9]{1,3}(?:\.[0-9]{1,6})?))?$/;

/**
 * Parses "sma:20,ema:50,rsi:14,bb:20:2" (string or repeated params). Undefined means the defaults (sma:20, rsi:14);
 * an empty string means none. Ranges come from the shared Indicator contract.
 */
export function parseIndicators(raw: unknown): Indicator[] {
  if (raw === undefined || raw === null) return DEFAULT_INDICATORS;
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((p) => (typeof p === 'string' ? p.split(',') : [p]));
  const out = new Map<string, Indicator>();
  for (const part of parts) {
    if (typeof part !== 'string') throw new ApiError('INVALID_REQUEST', 'indicators must be a comma-separated string.', { details: [{ field: 'indicators', reason: 'Not a string.' }] });
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const m = TOKEN_RE.exec(token);
    const bad = (reason: string) => new ApiError('INVALID_REQUEST', `Unsupported indicator "${token.slice(0, 32)}".`, { details: [{ field: 'indicators', reason }] });
    if (!m) throw bad('Use sma:N, ema:N, rsi:N or bb:N[:k], e.g. sma:20,ema:50,rsi:14,bb:20:2.');
    const kind = m[1] === 'bb' ? 'bbands' : m[1];
    // k is canonicalised (2, 2.0 and 02.000 are one indicator), so equal requests share one key and one cache entry.
    const candidate = kind === 'bbands' ? { kind, period: Number(m[2]), k: new D(m[3] ?? '2').toString() } : { kind, period: Number(m[2]) };
    if (kind !== 'bbands' && m[3] !== undefined) throw bad('Only bb takes a second parameter (k).');
    const parsed = Indicator.safeParse(candidate);
    if (!parsed.success) throw bad(kind === 'rsi' ? 'RSI period must be 2..100.' : 'Period must be 2..500.');
    out.set(indicatorKey(parsed.data), parsed.data);
  }
  if (out.size > MAX_INDICATORS) throw new ApiError('INVALID_REQUEST', `At most ${MAX_INDICATORS} indicators per request.`, { details: [{ field: 'indicators', reason: 'Too many.' }] });
  return [...out.values()];
}

/** LRU bounded by total weight (about the number of values held), so a few 5,000-bar entries cannot exhaust memory. */
class WeightedLru<V> {
  private readonly map = new Map<string, { v: V; w: number }>();
  private total = 0;
  constructor(private readonly maxWeight: number) {}
  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.v;
  }
  set(key: string, v: V, weight: number): void {
    const w = Math.max(1, weight);
    if (w > this.maxWeight) return;
    const old = this.map.get(key);
    if (old) {
      this.total -= old.w;
      this.map.delete(key);
    }
    this.map.set(key, { v, w });
    this.total += w;
    while (this.total > this.maxWeight) {
      const oldest = this.map.keys().next().value as string;
      this.total -= this.map.get(oldest)!.w;
      this.map.delete(oldest);
    }
  }
}

type IndicatorSeries = Array<string | BollingerPoint | null>;
/** Indicator series by (frozen window, normalized indicator). Windows are immutable, so an entry is never stale. */
const seriesCache = new WeightedLru<IndicatorSeries>(150_000);

/**
 * Indicator series over `bars`. With `windowKey` (identifying exactly these bars: series or snapshot, data revision
 * and window length) each series is cached, so the same indicator over the same frozen window is computed once.
 */
export function computeIndicators(bars: readonly Bar[], indicators: readonly Indicator[], windowKey?: string): Record<string, IndicatorOutput> {
  const closes = bars.map((b) => b.close);
  const out: Record<string, IndicatorOutput> = {};
  for (const ind of indicators) {
    const key = windowKey === undefined ? undefined : `${windowKey}|${indicatorToken(ind)}`;
    let series = key === undefined ? undefined : seriesCache.get(key);
    if (!series) {
      if (ind.kind === 'sma') series = smaSeries(closes, ind.period);
      else if (ind.kind === 'ema') series = emaSeries(closes, ind.period);
      else if (ind.kind === 'rsi') series = rsiSeries(closes, ind.period);
      else series = bollingerSeries(closes, ind.period, ind.k);
      if (key !== undefined) seriesCache.set(key, series, series.length);
    }
    out[indicatorKey(ind)] = {
      kind: ind.kind,
      params: ind.kind === 'bbands' ? { period: ind.period, k: ind.k } : { period: ind.period },
      last: series[series.length - 1] ?? null,
      series,
    };
  }
  return out;
}

/**
 * Relative cost per bar of each series, in SMA passes (measured on the engine: EMA ~2×, Wilder RSI ~9× and Bollinger
 * ~10× a sliding SMA, because of exact decimal division and square roots at every point).
 */
const SERIES_WEIGHT: Record<Indicator['kind'], number> = { sma: 1, ema: 2, rsi: 9, bbands: 10 };
/** The facts without extra indicators: range, SMA cross up and down, settled bar and the facts RSI (~12 SMA passes). */
const FACTS_WEIGHT = 12;

/**
 * Engine work to describe `n` bars with these indicators, in SMA-pass bar visits. Every part is linear in n (the
 * engine uses sliding windows): the facts (FACTS_WEIGHT·n plus the SMA period's warm-up), each indicator series
 * (SERIES_WEIGHT·n), and the facts ledger's own value of every EMA and of every RSI other than the facts RSI.
 */
export function describeWork(n: number, indicators: readonly Indicator[]): number {
  const N = indicators.find((i) => i.kind === 'sma')?.period ?? 20;
  const factsRsi = indicators.find((i) => i.kind === 'rsi')?.period ?? 14;
  let perBar = FACTS_WEIGHT;
  for (const ind of indicators) {
    perBar += SERIES_WEIGHT[ind.kind];
    if (ind.kind === 'ema' || (ind.kind === 'rsi' && ind.period !== factsRsi)) perBar += SERIES_WEIGHT[ind.kind];
  }
  return perBar * n + N;
}

/** The most bars (≤ n) whose description fits the budget; at least 1. describeWork grows with n. */
function barsWithinBudget(n: number, indicators: readonly Indicator[], budget: number): number {
  let lo = 1;
  let hi = n;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (describeWork(mid, indicators) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Throws 422 UNSUPPORTED_OPERATION when describing `n` bars with these indicators exceeds the per-request budget. */
export function assertDescribeBudget(n: number, indicators: readonly Indicator[], budget = DESCRIBE_WORK_BUDGET): void {
  const units = describeWork(n, indicators);
  if (units <= budget) return;
  const fits = barsWithinBudget(n, indicators, budget);
  const fmt = (x: number) => x.toLocaleString('en-US');
  throw new ApiError(
    'UNSUPPORTED_OPERATION',
    `Describing ${fmt(n)} bars with these indicators needs about ${fmt(units)} bar visits; one request may use at most ${fmt(budget)}. Ask for bars=${fits} or fewer, or use shorter periods.`,
    { details: [{ field: 'bars', reason: `At most ${fits} bars fit with these indicators.` }, { field: 'indicators', reason: 'Long SMA and Bollinger periods cost the most.' }] },
  );
}

function ageSeconds(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((nowMs - t) / 1000)) : null;
}

/** Human label of where the numbers come from, used in the first summary line. */
export function sourceText(src: ChartSource): string {
  if (src.mode === 'snapshot') return `${src.providerLabel} snapshot captured ${src.capturedAt ?? 'earlier'} (frozen${src.synthetic ? ', not market data' : ''})`;
  if (src.synthetic) return `${src.providerLabel} (synthetic, not market data)`;
  const age = src.ageSeconds !== null ? `, last update ${src.ageSeconds} s ago` : '';
  switch (src.transport) {
    case 'live':
      return `${src.providerLabel} (${src.detail?.startsWith('Polling') ? 'live via REST polling' : 'live'}${age})`;
    case 'degraded':
      return `${src.providerLabel} (feed degraded${age})`;
    case 'reconnecting':
      return `${src.providerLabel} (reconnecting${age})`;
    case 'connecting':
      return `${src.providerLabel} (connecting)`;
    case 'closed':
      // An unwatched curated series: the server stops spending credits on it until someone opens it again.
      return `${src.providerLabel} (not updated while nobody watches${age})`;
    default:
      return `${src.providerLabel}${age ? ` (${age.slice(2)})` : ''}`;
  }
}

// ------------------------------------------------------------------------------------------------ series access

/** A consistent, immutable view of one buffer at one revision. */
export interface FrozenSeries {
  identity: SeriesIdentity;
  name: string;
  dataRevision: string;
  bars: readonly Bar[];
  source: ChartSource;
  frozenAt: string;
}

export function seriesName(market: MarketRegistry, identity: SeriesIdentity): string {
  const item = market.instruments().find((i) => i.seriesOptions.some((o) => o.seriesKey === identity.seriesKey));
  return item?.name ?? identity.symbol;
}

/** Reads revision and bars together with no await in between; the buffer swaps both atomically on every commit. */
export function freezeSeries(market: MarketRegistry, buffer: SeriesBuffer): FrozenSeries {
  const dataRevision = buffer.revision;
  const bars = buffer.atRevision(dataRevision) ?? buffer.current();
  const now = Date.now();
  const identity = { ...buffer.identity };
  const synthetic = isSynthetic(identity);
  const status = buffer.status;
  return {
    identity,
    name: seriesName(market, identity),
    dataRevision,
    bars,
    frozenAt: new Date(now).toISOString(),
    source: {
      provider: identity.provider,
      providerLabel: providerLabel(identity),
      mode: synthetic ? 'synthetic' : 'live',
      synthetic,
      transport: status.transport,
      detail: status.detail,
      lastObservedAt: status.lastObservationAt,
      ageSeconds: ageSeconds(status.lastObservationAt, now),
    },
  };
}

export interface SeriesSelector {
  seriesKey?: string | undefined;
  symbol?: string | undefined;
  interval?: string | undefined;
}

/**
 * Picks an already-loaded series (MarketRegistry.get: never creates, never calls upstream). A public caller must not
 * be able to make the server open a series or spend provider credits. Without a selector: the registry's default
 * series if loaded, else market data before the synthetic series.
 */
export function resolveSeries(market: MarketRegistry, q: SeriesSelector): SeriesBuffer {
  const loaded = agentVisibleSeries(market);
  const loadedList = loaded.map((i) => `${i.symbol} ${i.interval} (${i.seriesKey})`).join(', ') || 'none';
  const unknown = (servedButIdle = false) =>
    new ApiError(
      'NOT_FOUND',
      servedButIdle
        ? `That series is served by Trace but not loaded right now (series load when someone opens them in the app). Loaded: ${loadedList}.`
        : `Series not loaded on this server. Loaded: ${loadedList}.`,
    );
  if (q.seriesKey) {
    const b = market.isCapturable(q.seriesKey) ? market.get(q.seriesKey) : undefined;
    if (!b) throw unknown(market.isCapturable(q.seriesKey) && market.knows(q.seriesKey));
    return b;
  }
  if (!q.symbol && !q.interval) {
    const def = market.defaultSeriesKey();
    const b = def ? market.get(def) : undefined;
    if (b) return b;
  }
  let candidates = loaded;
  if (q.symbol) {
    const sym = q.symbol.trim().toUpperCase();
    candidates = candidates.filter((i) => i.symbol.toUpperCase() === sym);
  }
  if (q.interval) candidates = candidates.filter((i) => i.interval === q.interval);
  const pick = candidates.find((i) => !isSynthetic(i)) ?? candidates[0];
  const buffer = pick ? market.get(pick.seriesKey) : undefined;
  if (!buffer) throw unknown(!!(q.symbol && q.interval && market.seriesKeyFor(q.symbol, q.interval)));
  return buffer;
}

/** Loaded series agents may read. The pipeline stress-test series is never capturable and never exposed to agents. */
function agentVisibleSeries(market: MarketRegistry): SeriesIdentity[] {
  return market.identities().filter((i) => market.isCapturable(i.seriesKey));
}

export function listLoadedSeries(market: MarketRegistry, origin: string) {
  return agentVisibleSeries(market).map((identity) => {
    const b = market.get(identity.seriesKey);
    const last = b?.last();
    const synthetic = isSynthetic(identity);
    return {
      seriesKey: identity.seriesKey,
      symbol: identity.symbol,
      name: seriesName(market, identity),
      interval: identity.interval,
      provider: identity.provider,
      mode: synthetic ? ('synthetic' as const) : ('live' as const),
      synthetic,
      assetType: identity.assetType,
      currency: identity.currency,
      venue: identity.venue,
      transport: b?.status.transport ?? null,
      barCount: b?.size() ?? 0,
      lastBarTime: last ? agentBar(last).time : null,
      chart: `${origin}/api/v1/agent/chart?seriesKey=${encodeURIComponent(identity.seriesKey)}`,
    };
  });
}

// ------------------------------------------------------------------------------------------------ description

interface DescriptionCore {
  bars: AgentBar[];
  contentHash: string;
  indicators: Record<string, IndicatorOutput>;
  facts: ChartFacts;
}

/**
 * LRU of computed cores, bounded by total size (bars plus indicator values held). Keys identify a frozen window
 * (data revision or immutable snapshot) and the normalized indicators, so a cached entry is never stale.
 */
const coreCache = new WeightedLru<DescriptionCore>(200_000);

/**
 * Cached or freshly computed description core. `windowKey` identifies exactly these bars; `indicators` must already
 * be normalized (parseIndicators). Fresh computations are admitted by `gate` and charged to it.
 */
function computeCore(identity: SeriesIdentity, bars: readonly Bar[], dataRevision: string, indicators: readonly Indicator[], policy: Policy, windowKey: string, gate?: EngineGate): DescriptionCore {
  const cacheKey = `${windowKey}|${indicators.map(indicatorToken).join(',')}`;
  const hit = coreCache.get(cacheKey);
  if (hit) return hit;
  const compute = (): DescriptionCore => {
    const agentBars = bars.map(agentBar);
    const facts = describeChart({
      bars,
      unit: identity.currency,
      smaPeriod: indicators.find((i) => i.kind === 'sma')?.period ?? 20,
      rsiPeriod: indicators.find((i) => i.kind === 'rsi')?.period ?? 14,
      policy,
      maxEvents: MAX_EVENTS,
      indicators,
    });
    return {
      bars: agentBars,
      contentHash: barsHash(identity.seriesKey, dataRevision, agentBars),
      indicators: computeIndicators(bars, indicators, windowKey),
      facts,
    };
  };
  const core = gate ? gate.run(compute) : compute();
  coreCache.set(cacheKey, core, bars.length * (2 + indicators.length));
  return core;
}

export interface DescribeOptions {
  bars: number;
  indicators: Indicator[];
  compact?: boolean;
  /** Admits and accounts fresh engine work (cached answers bypass it). */
  gate?: EngineGate;
}

function links(origin: string, path: string, params: Record<string, string>): ChartDescription['links'] {
  const qs = new URLSearchParams(params);
  const text = new URLSearchParams({ ...params, format: 'text' });
  return {
    self: `${origin}${path}?${qs.toString()}`,
    text: `${origin}${path}?${text.toString()}`,
    openapi: `${origin}/api/v1/openapi.json`,
    llms: `${origin}/llms.txt`,
    mcp: `${origin}/mcp`,
  };
}

function finish(base: Omit<ChartDescription, 'summary' | 'disclaimer' | 'indicators' | 'bars' | 'facts' | 'contentHash' | 'barCount'>, core: DescriptionCore, compact: boolean): ChartDescription {
  const summary = chartFactsText(core.facts, { symbol: base.instrument.symbol, interval: base.interval, source: sourceText(base.source) });
  const indicators = compact
    ? Object.fromEntries(Object.entries(core.indicators).map(([k, { series: _series, ...rest }]) => [k, rest]))
    : core.indicators;
  return {
    ...base,
    contentHash: core.contentHash,
    barCount: core.bars.length,
    ...(compact ? {} : { bars: core.bars }),
    indicators,
    facts: core.facts,
    summary,
    disclaimer: DISCLAIMER,
  };
}

/** Describes the most recent `bars` bars of a live (or synthetic) buffer, frozen at one revision. */
export function describeLive(market: MarketRegistry, buffer: SeriesBuffer, opts: DescribeOptions, origin: string): ChartDescription {
  const frozen = freezeSeries(market, buffer);
  const window = frozen.bars.slice(-opts.bars);
  const tokens = opts.indicators.map(indicatorToken).join(',');
  assertDescribeBudget(window.length, opts.indicators);
  const core = computeCore(frozen.identity, window, frozen.dataRevision, opts.indicators, DEFAULT_POLICY, `live|${frozen.identity.seriesKey}|${frozen.dataRevision}|${window.length}`, opts.gate);
  const id = frozen.identity;
  return finish(
    {
      instrument: { symbol: id.symbol, name: frozen.name, assetType: id.assetType, currency: id.currency, venue: id.venue },
      interval: id.interval,
      seriesKey: id.seriesKey,
      source: frozen.source,
      asOf: frozen.frozenAt,
      dataRevision: frozen.dataRevision,
      links: links(origin, '/api/v1/agent/chart', { seriesKey: id.seriesKey, bars: String(opts.bars), indicators: tokens }),
    },
    core,
    opts.compact ?? false,
  );
}

/** Same shape for a frozen, owner-checked snapshot. `bars` limits the window to the last N snapshot bars. */
export function describeSnapshot(market: MarketRegistry, frozen: { snapshot: Snapshot; bars: readonly Bar[] }, opts: DescribeOptions, origin: string): ChartDescription {
  const snap = frozen.snapshot;
  const id = snap.series;
  const window = frozen.bars.slice(-opts.bars);
  const tokens = opts.indicators.map(indicatorToken).join(',');
  assertDescribeBudget(window.length, opts.indicators);
  // Snapshots are immutable and owner-checked before this point, so (id, window length) names the bars exactly.
  const core = computeCore(id, window, snap.dataRevision, opts.indicators, snap.policy, `snap|${snap.id}|${window.length}`, opts.gate);
  const synthetic = isSynthetic(id);
  const params: Record<string, string> = { bars: String(opts.bars), indicators: tokens };
  if (opts.compact) params.compact = 'true';
  return finish(
    {
      instrument: { symbol: id.symbol, name: seriesName(market, id), assetType: id.assetType, currency: id.currency, venue: id.venue },
      interval: id.interval,
      seriesKey: id.seriesKey,
      source: {
        provider: id.provider,
        providerLabel: providerLabel(id),
        mode: 'snapshot',
        synthetic,
        transport: null,
        detail: null,
        lastObservedAt: null,
        ageSeconds: null,
        capturedAt: snap.capturedAt,
      },
      asOf: snap.capturedAt,
      dataRevision: snap.dataRevision,
      snapshot: {
        id: snap.id,
        contentHash: snap.contentHash,
        capturedAt: snap.capturedAt,
        cutoffAt: snap.cutoffAt,
        barCount: snap.barCount,
        dataRevision: snap.dataRevision,
        engineVersion: snap.engineVersion,
        policy: snap.policy,
      },
      links: links(origin, `/api/v1/snapshots/${encodeURIComponent(snap.id)}/describe`, params),
    },
    core,
    opts.compact ?? false,
  );
}

/** The plain-text rendering: the deterministic summary plus provenance. No model is involved. */
export function descriptionText(d: ChartDescription): string {
  const lines = [d.summary, ''];
  if (d.snapshot) lines.push(`Snapshot ${d.snapshot.id} · content hash ${d.snapshot.contentHash}`);
  lines.push(`Series ${d.seriesKey} · data revision ${d.dataRevision} · as of ${d.asOf}`);
  lines.push(`Bars hash (sha256): ${d.contentHash}`);
  lines.push(`JSON: ${d.links.self}`);
  return lines.join('\n') + '\n';
}

// ------------------------------------------------------------------------------------------------ routes

const ChartQuery = z.object({
  seriesKey: Id.optional(),
  symbol: z.string().min(1).max(64).optional(),
  interval: z.string().min(1).max(16).optional(),
  bars: z.coerce.number().int().min(1).max(AGENT_MAX_BARS).default(AGENT_DEFAULT_BARS),
  indicators: z.union([z.string().max(200), z.array(z.string().max(200)).max(MAX_INDICATORS)]).optional(),
  format: z.enum(['json', 'text']).optional(),
});

const DescribeQuery = z.object({
  bars: z.coerce.number().int().min(1).max(SNAPSHOT_MAX_BARS).optional(),
  indicators: z.union([z.string().max(200), z.array(z.string().max(200)).max(MAX_INDICATORS)]).optional(),
  format: z.enum(['json', 'text']).optional(),
  compact: z.enum(['true', 'false', '1', '0']).optional(),
});

function wantsText(req: FastifyRequest, format: 'json' | 'text' | undefined): boolean {
  if (format) return format === 'text';
  const accept = String(req.headers.accept ?? '');
  return accept.includes('text/plain') && !accept.includes('application/json');
}

/** CORS for public read-only GETs, applied on every response of the route including errors. */
export async function publicCorsOnSend(_req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
  reply.header('Access-Control-Allow-Origin', '*');
  reply.header('Access-Control-Expose-Headers', 'Retry-After');
  return payload;
}

export function publicPreflight(_req: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply
    .code(204)
    .header('Access-Control-Allow-Origin', '*')
    .header('Access-Control-Allow-Methods', 'GET, OPTIONS')
    .header('Access-Control-Allow-Headers', 'Accept, Content-Type')
    .header('Access-Control-Max-Age', '600')
    .send();
}

export function registerAgentApi(app: FastifyInstance, s: Services): void {
  const publicLimiter = new RateLimiter(PUBLIC_REQUESTS_PER_MINUTE, 60_000);
  // Owner sessions: 120/min. Share links: 240/min per link and 60/min per (link, address), never the owner's budget.
  const describeLimits = new ReadLimits(120, 240, 60);
  const limitPublic = (req: FastifyRequest) => {
    if (!publicLimiter.take(req.ip)) {
      throw new ApiError('RATE_LIMITED', `Public agent API: at most ${PUBLIC_REQUESTS_PER_MINUTE} requests per minute per address.`, { retryAfterSeconds: 60 });
    }
  };

  app.options('/api/v1/agent/chart', publicPreflight);
  app.get('/api/v1/agent/chart', { onSend: publicCorsOnSend }, async (req, reply) => {
    limitPublic(req);
    const q = parseOr400(ChartQuery, req.query);
    const buffer = resolveSeries(s.market, q);
    const origin = publicOriginFor(req, s.config);
    const d = describeLive(s.market, buffer, { bars: q.bars, indicators: parseIndicators(q.indicators), gate: s.engineGate }, origin);
    reply.header('Cache-Control', 'no-store').header('Vary', 'Accept');
    if (wantsText(req, q.format)) return reply.type('text/plain; charset=utf-8').send(descriptionText(d));
    return { requestId: req.id, ...d };
  });

  app.options('/api/v1/agent/instruments', publicPreflight);
  app.get('/api/v1/agent/instruments', { onSend: publicCorsOnSend }, async (req, reply) => {
    limitPublic(req);
    reply.header('Cache-Control', 'no-store');
    return { requestId: req.id, items: listLoadedSeries(s.market, publicOriginFor(req, s.config)) };
  });

  // Owner (cookie) or share-token read of a frozen snapshot; the "Explain with engine facts" source.
  app.get('/api/v1/snapshots/:snapshotId/describe', async (req, reply) => {
    const ctx = s.sessions.requireRead(req);
    if (!describeLimits.take(ctx, req.ip)) throw new ApiError('RATE_LIMITED', 'Too many requests; slow down.', { retryAfterSeconds: 30 });
    const { snapshotId } = parseOr400(z.object({ snapshotId: Id }), req.params);
    const q = parseOr400(DescribeQuery, req.query);
    const frozen = s.snapshots.load(ctx.sessionId, snapshotId);
    const d = describeSnapshot(
      s.market,
      frozen,
      { bars: Math.min(q.bars ?? SNAPSHOT_MAX_BARS, SNAPSHOT_MAX_BARS), indicators: parseIndicators(q.indicators), compact: q.compact === 'true' || q.compact === '1', gate: s.engineGate },
      publicOriginFor(req, s.config),
    );
    reply.header('Cache-Control', 'private, no-store').header('Vary', 'Accept');
    if (wantsText(req, q.format)) return reply.type('text/plain; charset=utf-8').send(descriptionText(d));
    return { requestId: req.id, ...d };
  });

  const serveLlms = async (req: FastifyRequest, reply: FastifyReply) => {
    const origin = publicOriginFor(req, s.config);
    const series = listLoadedSeries(s.market, origin);
    return reply.header('Cache-Control', 'public, max-age=300').type('text/plain; charset=utf-8').send(llmsTxt(origin, s.config.version, series));
  };
  app.get('/llms.txt', { onSend: publicCorsOnSend }, serveLlms);
  app.get('/.well-known/llms.txt', { onSend: publicCorsOnSend }, serveLlms);

  app.options('/api/v1/openapi.json', publicPreflight);
  app.get('/api/v1/openapi.json', { onSend: publicCorsOnSend }, async (req, reply) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return openApiDocument(publicOriginFor(req, s.config), s.config.version);
  });
}
