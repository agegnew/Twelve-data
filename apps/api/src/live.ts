// Agent Pen: a private link that lets the person's own agent (Claude Code, Claude Desktop, any MCP client) see their
// live chart and draw on it. The browser creates the link, publishes what it shows (series, visible window,
// indicators, drawings, alerts, echoes) and listens on a server-sent event stream; the agent connects to
// /mcp?live=<token> and gets get_view, draw, clear_drawings and control_chart. Links live in memory (one server
// instance), expire after 12 hours, and the person can end them at any time. The token is a capability: it only
// reaches that one person's chart, and only to read the view they published and to add drawings and requests that
// their browser checks again before applying.
import type { AgentAction, AgentDrawing, Bar, DrawTone } from '@trace/contracts';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { agentBar, resolveSeries } from './agentApi.ts';
import { publicOriginFor } from './agentDocs.ts';
import { barRef } from './ai/chartDraw.ts';
import { RateLimiter } from './auth.ts';
import { ApiError, notFound, parseOr400 } from './errors.ts';
import type { Services } from './routes.ts';

export const LIVE_TOKEN_PREFIX = 'tlv_';
export const LIVE_LIMITS = { ttlMs: 12 * 60 * 60 * 1000, perOwner: 3, total: 500, activity: 40, drawingsPerCall: 8, actionsPerCall: 4, viewBars: 120 } as const;

// ------------------------------------------------------------------------------------------------ the view

const Text = (max: number) => z.string().max(max);
const Dec = z.string().regex(/^-?\d{1,15}(?:\.\d{1,20})?$/);

/** What the browser publishes: only what the person can see on their screen. */
export const LiveViewBody = z.strictObject({
  seriesKey: Text(200),
  symbol: Text(64),
  interval: Text(16),
  provider: Text(64),
  visible: z.strictObject({ fromBarId: Text(128), toBarId: Text(128), count: z.number().int().min(0).max(100_000) }).nullable(),
  latest: z.strictObject({ barId: Text(128), time: Text(40), open: Dec, high: Dec, low: Dec, close: Dec, forming: z.boolean() }).nullable(),
  /** The view line the copilot gets ("the person is looking at …"). */
  summary: Text(400),
  indicators: z.array(Text(40)).max(12),
  /** The person's drawings, in the same words the copilot gets (newest last). */
  drawings: z.array(Text(300)).max(40),
  /** Marks already on the chart from Trace's analyst or an agent. */
  marks: z.array(Text(300)).max(40),
  alerts: z.array(z.strictObject({ price: Dec, label: Text(80) })).max(20),
  echoes: z.array(Text(300)).max(6),
  /** Outcome of the last control_chart request, as the browser applied it. */
  applied: z.array(Text(200)).max(8),
});
export type LiveView = z.infer<typeof LiveViewBody>;

export interface LiveActivity {
  at: string;
  client: string;
  tool: string;
  summary: string;
}

export type LiveEvent =
  | { seq: number; type: 'draw'; drawings: AgentDrawing[]; clear: boolean; by: string }
  | { seq: number; type: 'actions'; actions: AgentAction[]; by: string }
  | { seq: number; type: 'activity'; item: LiveActivity }
  | { seq: number; type: 'ended' };
type NewEvent = LiveEvent extends infer E ? (E extends LiveEvent ? Omit<E, 'seq'> : never) : never;

export interface LiveLink {
  id: string;
  token: string;
  owner: string;
  createdAt: number;
  expiresAt: number;
  view: LiveView | null;
  viewAt: number | null;
  activity: LiveActivity[];
  lastAgentAt: number | null;
  seq: number;
  listeners: Set<(e: LiveEvent) => void>;
}

export class LiveLinks {
  private byToken = new Map<string, LiveLink>();
  private byId = new Map<string, LiveLink>();
  constructor(private readonly now: () => number = Date.now) {}

  create(owner: string): LiveLink {
    this.sweep();
    const mine = [...this.byId.values()].filter((l) => l.owner === owner).sort((a, b) => a.createdAt - b.createdAt);
    while (mine.length >= LIVE_LIMITS.perOwner) this.end(mine.shift()!);
    if (this.byId.size >= LIVE_LIMITS.total) throw new ApiError('RATE_LIMITED', 'Too many live links on this server right now; try again later.', { retryAfterSeconds: 300 });
    const t = this.now();
    const link: LiveLink = {
      id: `lnk_${randomBytes(10).toString('hex')}`,
      token: `${LIVE_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`,
      owner,
      createdAt: t,
      expiresAt: t + LIVE_LIMITS.ttlMs,
      view: null,
      viewAt: null,
      activity: [],
      lastAgentAt: null,
      seq: 0,
      listeners: new Set(),
    };
    this.byToken.set(link.token, link);
    this.byId.set(link.id, link);
    return link;
  }

  /** The link an agent's token opens, or null (unknown, ended or expired). */
  byAgentToken(token: string): LiveLink | null {
    const l = this.byToken.get(token);
    if (!l) return null;
    if (l.expiresAt <= this.now()) {
      this.end(l);
      return null;
    }
    return l;
  }

  /** The person's own link (non-disclosing 404 for anyone else's). */
  owned(owner: string, id: string): LiveLink {
    const l = this.byId.get(id);
    if (!l || l.owner !== owner) throw notFound('Live link');
    if (l.expiresAt <= this.now()) {
      this.end(l);
      throw notFound('Live link');
    }
    return l;
  }

  end(l: LiveLink): void {
    if (!this.byId.delete(l.id)) return;
    this.byToken.delete(l.token);
    this.emit(l, { type: 'ended' });
    l.listeners.clear();
  }

  publish(l: LiveLink, view: LiveView): void {
    l.view = view;
    l.viewAt = this.now();
  }

  emit(l: LiveLink, e: NewEvent): void {
    const ev = { ...e, seq: ++l.seq } as LiveEvent;
    for (const fn of l.listeners) {
      try {
        fn(ev);
      } catch {
        /* a broken listener never stops the others */
      }
    }
  }

  record(l: LiveLink, item: Omit<LiveActivity, 'at'>): void {
    const a = { ...item, at: new Date(this.now()).toISOString() };
    l.activity = [...l.activity, a].slice(-LIVE_LIMITS.activity);
    l.lastAgentAt = this.now();
    this.emit(l, { type: 'activity', item: a });
  }

  subscribe(l: LiveLink, fn: (e: LiveEvent) => void): () => void {
    l.listeners.add(fn);
    return () => l.listeners.delete(fn);
  }

  private sweep(): void {
    const t = this.now();
    for (const l of [...this.byId.values()]) if (l.expiresAt <= t) this.end(l);
  }
}

// ------------------------------------------------------------------------------------------------ what the agent sees

export interface AgentViewOut {
  text: string;
  structured: Record<string, unknown>;
}

function liveBars(s: Services, seriesKey: string): readonly Bar[] | null {
  try {
    return resolveSeries(s.market, { seriesKey }).current();
  } catch {
    return null;
  }
}

/** get_view: the person's screen in words, plus the visible candles (ids and exact OHLC) to draw on. */
export function agentView(s: Services, l: LiveLink, now = Date.now()): AgentViewOut {
  const v = l.view;
  const connected = l.listeners.size > 0;
  if (!v) {
    return {
      text: connected ? 'The person opened the link but their chart has not loaded yet. Try again in a few seconds.' : "The person's Trace tab is not connected right now. Ask them to open Trace and keep the Agent tab's link active.",
      structured: { connected, view: null },
    };
  }
  const age = l.viewAt ? Math.round((now - l.viewAt) / 1000) : null;
  const bars = liveBars(s, v.seriesKey) ?? [];
  let visible: ReturnType<typeof agentBar>[] = [];
  if (v.visible && bars.length) {
    const a = bars.findIndex((b) => b.id === v.visible!.fromBarId);
    const b = bars.findIndex((x) => x.id === v.visible!.toBarId);
    if (a >= 0 && b >= a) visible = bars.slice(Math.max(a, b + 1 - LIVE_LIMITS.viewBars), b + 1).map(agentBar);
  }
  const lines = [
    `${v.summary}${connected ? '' : ' (The tab is not connected right now: this is the last view it sent.)'}`,
    v.latest ? `Latest candle ${v.latest.barId} (${v.latest.time}${v.latest.forming ? ', still forming' : ''}): open ${v.latest.open}, high ${v.latest.high}, low ${v.latest.low}, close ${v.latest.close}.` : null,
    v.indicators.length ? `Indicators on the chart: ${v.indicators.join(', ')}.` : 'No indicators besides the candles.',
    v.drawings.length ? `Their drawings (newest last):\n${v.drawings.map((d) => `- ${d}`).join('\n')}` : 'They have not drawn anything.',
    v.marks.length ? `Marks already on the chart (from Trace or an agent):\n${v.marks.map((d) => `- ${d}`).join('\n')}` : null,
    v.alerts.length ? `Price alerts: ${v.alerts.map((a) => `${a.label} at ${a.price}`).join('; ')}.` : null,
    v.echoes.length ? v.echoes.join('\n') : null,
    v.applied.length ? `Your last control_chart request: ${v.applied.join('; ')}.` : null,
    visible.length ? `The structured result has the ${visible.length} candles on their screen (ids and exact OHLC); draw with those ids, "last", "last-N" or "last+N".` : null,
  ].filter(Boolean);
  return {
    text: lines.join('\n'),
    structured: { connected, viewAgeSeconds: age, view: v, visibleBars: visible, linkExpiresAt: new Date(l.expiresAt).toISOString() },
  };
}

// ------------------------------------------------------------------------------------------------ agent input

const TONES = ['support', 'resistance', 'level', 'bull', 'bear', 'note'] as const;
const PriceIn = z.union([z.string().max(40), z.number().finite()]);
const BarIn = z.string().min(1).max(140);
const LabelIn = z.string().max(80).optional();

export const DrawInput = z.strictObject({
  kind: z.enum(['line', 'zone', 'trend', 'circle', 'box', 'arrow', 'highlight', 'text', 'path']),
  bar: BarIn.optional(),
  toBar: BarIn.optional(),
  price: PriceIn.optional(),
  toPrice: PriceIn.optional(),
  low: PriceIn.optional(),
  high: PriceIn.optional(),
  direction: z.enum(['up', 'down']).optional(),
  points: z.array(z.strictObject({ bar: BarIn, price: PriceIn })).min(2).max(12).optional(),
  label: LabelIn,
  tone: z.enum(TONES).optional(),
});
export const DrawArgs = z.strictObject({ drawings: z.array(DrawInput).min(1).max(LIVE_LIMITS.drawingsPerCall), clear: z.boolean().optional() });

const ActionIn = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('series'), symbol: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./:-]{0,31}$/).optional(), interval: z.enum(['1min', '5min', '15min', '1h', '1day']).optional() }),
  z.strictObject({ kind: z.literal('indicator'), op: z.enum(['add', 'remove']), indicator: z.enum(['sma', 'ema', 'bbands', 'rsi', 'volume']), period: z.number().int().min(2).max(500).optional(), k: z.string().regex(/^\d{1,2}(?:\.\d)?$/).optional() }),
  z.strictObject({ kind: z.literal('zoom'), to: z.enum(['latest', 'all', 'bars', 'bar']), bars: z.number().int().min(10).max(5000).optional(), bar: BarIn.optional() }),
  z.strictObject({ kind: z.literal('alert'), price: PriceIn, label: z.string().max(40).optional() }),
  z.strictObject({ kind: z.literal('scan'), direction: z.enum(['up', 'down']).optional(), period: z.number().int().min(2).max(500).optional() }),
  z.strictObject({ kind: z.literal('echoes'), window: z.number().int().min(10).max(120).optional(), horizon: z.number().int().min(3).max(120).optional() }),
]);
export const ControlArgs = z.strictObject({ actions: z.array(ActionIn).min(1).max(LIVE_LIMITS.actionsPerCall) });

const cleanLabel = (s: string | undefined, fallback: string) => (s ?? '').replace(/[\u0000-\u001f<>{}@]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || fallback;

function price(v: string | number | undefined, what: string): string {
  if (v === undefined) throw new ApiError('INVALID_REQUEST', `${what} is required.`);
  const t = typeof v === 'number' ? String(v) : v.trim().replace(/,/g, '');
  if (!/^\d{1,15}(?:\.\d{1,20})?$/.test(t) || Number(t) <= 0) throw new ApiError('INVALID_REQUEST', `${what} must be a positive decimal price (got ${String(v).slice(0, 40)}).`);
  return t.replace(/^0+(?=\d)/, '');
}

/** Turns an agent's drawings into the chart's drawing contract, resolving candles against the person's series. */
export function toDrawings(input: z.infer<typeof DrawArgs>['drawings'], bars: readonly Bar[]): AgentDrawing[] {
  const n = bars.length;
  if (!n) throw new ApiError('INVALID_REQUEST', 'The chart has no candles yet.');
  const ctx = { bars, index: new Map(bars.map((b, i) => [b.id, i])), ledger: [], message: '' };
  const idx = (tok: string | undefined, what: string, future = false): number => {
    const i = barRef(tok, ctx);
    if (i === null) throw new ApiError('INVALID_REQUEST', `${what} "${String(tok).slice(0, 40)}" is not a candle on this chart. Use an id from get_view, "last", "last-N" or "last+N".`);
    if (i >= n && !future) throw new ApiError('INVALID_REQUEST', `${what} must be a candle that exists (not a future one).`);
    return i;
  };
  const id = (i: number) => (i < n ? bars[i]!.id : `${bars[n - 1]!.id}+${i - (n - 1)}`);
  const span = (a: number, b: number) => {
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    let hiS = '';
    let loS = '';
    for (let k = Math.min(a, b); k <= Math.min(n - 1, Math.max(a, b)); k++) {
      if (Number(bars[k]!.high) > hi) [hi, hiS] = [Number(bars[k]!.high), bars[k]!.high];
      if (Number(bars[k]!.low) < lo) [lo, loS] = [Number(bars[k]!.low), bars[k]!.low];
    }
    return { low: loS, high: hiS };
  };
  return input.map((d): AgentDrawing => {
    const tone: DrawTone = d.tone ?? 'level';
    const label = cleanLabel(d.label, 'Agent');
    switch (d.kind) {
      case 'line':
        return { kind: 'line', price: price(d.price, 'price'), label, tone, by: 'agent' };
      case 'zone': {
        const a = price(d.low ?? d.price, 'low');
        const b = price(d.high ?? d.toPrice, 'high');
        return { kind: 'zone', from: a, to: b, label, tone, by: 'agent' };
      }
      case 'trend':
        return { kind: 'trend', fromBarId: id(idx(d.bar, 'bar', true)), fromPrice: price(d.price, 'price'), toBarId: id(idx(d.toBar, 'toBar', true)), toPrice: price(d.toPrice, 'toPrice'), label, by: 'agent' };
      case 'circle': {
        const a = idx(d.bar, 'bar');
        const b = d.toBar ? idx(d.toBar, 'toBar') : a;
        return { kind: 'circle', barId: id(a), ...(b !== a ? { toBarId: id(b) } : {}), price: null, label, tone, by: 'agent' };
      }
      case 'box': {
        const a = idx(d.bar, 'bar');
        const b = idx(d.toBar ?? d.bar, 'toBar');
        const fit = span(a, b);
        return { kind: 'box', fromBarId: id(Math.min(a, b)), toBarId: id(Math.max(a, b)), low: d.low !== undefined ? price(d.low, 'low') : fit.low, high: d.high !== undefined ? price(d.high, 'high') : fit.high, label, tone, by: 'agent' };
      }
      case 'arrow': {
        const i = idx(d.bar, 'bar', true);
        const up = (d.direction ?? 'up') === 'up';
        const at = d.price !== undefined ? price(d.price, 'price') : i < n ? (up ? bars[i]!.low : bars[i]!.high) : bars[n - 1]!.close;
        return { kind: 'arrow', barId: id(i), price: at, direction: up ? 'up' : 'down', label, tone, by: 'agent' };
      }
      case 'highlight': {
        const a = idx(d.bar, 'bar');
        const b = idx(d.toBar ?? d.bar, 'toBar');
        return { kind: 'highlight', fromBarId: id(Math.min(a, b)), toBarId: id(Math.max(a, b)), label, tone, by: 'agent' };
      }
      case 'text': {
        const i = idx(d.bar, 'bar', true);
        return { kind: 'text', barId: id(i), price: d.price !== undefined ? price(d.price, 'price') : bars[Math.min(i, n - 1)]!.high, label, tone, by: 'agent' };
      }
      case 'path': {
        if (!d.points) throw new ApiError('INVALID_REQUEST', 'A path needs points: [{bar, price}, …] (at least 2).');
        return { kind: 'path', points: d.points.map((p, k) => ({ barId: id(idx(p.bar, `points[${k}].bar`, true)), price: price(p.price, `points[${k}].price`) })), label, tone, by: 'agent' };
      }
    }
  });
}

export function toActions(input: z.infer<typeof ControlArgs>['actions'], bars: readonly Bar[]): AgentAction[] {
  const ctx = { bars, index: new Map(bars.map((b, i) => [b.id, i])), ledger: [], message: '' };
  return input.map((a): AgentAction => {
    switch (a.kind) {
      case 'series':
        if (!a.symbol && !a.interval) throw new ApiError('INVALID_REQUEST', 'A series change needs a symbol, an interval, or both.');
        return { kind: 'series', symbol: a.symbol?.toUpperCase() ?? null, interval: a.interval ?? null };
      case 'indicator':
        return { kind: 'indicator', op: a.op, indicator: a.indicator, period: a.period ?? null, k: a.k ?? null };
      case 'zoom': {
        if (a.to === 'bars') return { kind: 'zoom', to: 'bars', bars: a.bars ?? 100, barId: null };
        if (a.to === 'bar') {
          const i = barRef(a.bar, ctx);
          if (i === null || i >= bars.length) throw new ApiError('INVALID_REQUEST', 'zoom to "bar" needs a candle id from get_view.');
          return { kind: 'zoom', to: 'bar', bars: null, barId: bars[i]!.id };
        }
        return { kind: 'zoom', to: a.to, bars: null, barId: null };
      }
      case 'alert':
        return { kind: 'alert', price: price(a.price, 'price'), label: cleanLabel(a.label, 'Agent alert') };
      case 'scan':
        return { kind: 'scan', period: a.period ?? null, direction: a.direction ?? 'up' };
      case 'echoes':
        return { kind: 'echoes', window: a.window ?? null, horizon: a.horizon ?? null };
    }
  });
}

/** The bars of the series the person is looking at, for resolving an agent's candle references. */
export function viewBars(s: Services, l: LiveLink): readonly Bar[] {
  if (!l.view) throw new ApiError('INVALID_REQUEST', "The person's chart has not shared its view yet. Call get_view first.");
  const bars = liveBars(s, l.view.seriesKey);
  if (!bars?.length) throw new ApiError('INVALID_REQUEST', `The series ${l.view.symbol} ${l.view.interval} has no candles on the server right now.`);
  return bars;
}

/** A short client name from the User-Agent ("claude-code", "Claude", …), for the activity feed. */
export function clientName(req: FastifyRequest): string {
  const ua = String(req.headers['user-agent'] ?? '');
  const name = ua.split(/[\s/(]/)[0]?.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32);
  return name || 'agent';
}

// ------------------------------------------------------------------------------------------------ browser routes

export function registerLiveRoutes(app: FastifyInstance, s: Services, live: LiveLinks): void {
  const createLimiter = new RateLimiter(20, 60 * 60 * 1000);
  const publishLimiter = new RateLimiter(240, 60_000);
  const LinkParams = z.object({ id: z.string().regex(/^lnk_[0-9a-f]{20}$/) });

  /** Server clock for the latency meter's clock-offset estimate (no auth, nothing stored). */
  app.get('/api/v1/time', async (_req, reply) => reply.header('Cache-Control', 'no-store').send({ serverTime: Date.now() }));

  app.post('/api/v1/live-links', async (req, reply) => {
    const ctx = s.sessions.requireWrite(req);
    if (!createLimiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Too many agent links this hour.', { retryAfterSeconds: 600 });
    const l = live.create(ctx.sessionId);
    const origin = req.headers.origin && s.config.allowedOrigins.has(req.headers.origin) ? req.headers.origin : publicOriginFor(req, s.config);
    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send({ id: l.id, token: l.token, mcpUrl: `${origin}/mcp?live=${l.token}`, expiresAt: new Date(l.expiresAt).toISOString() });
  });

  app.delete('/api/v1/live-links/:id', async (req, reply) => {
    const ctx = s.sessions.requireWrite(req);
    const { id } = parseOr400(LinkParams, req.params);
    live.end(live.owned(ctx.sessionId, id));
    return reply.code(204).send();
  });

  app.put('/api/v1/live-links/:id/view', async (req, reply) => {
    const ctx = s.sessions.requireWrite(req);
    if (!publishLimiter.take(ctx.sessionId)) throw new ApiError('RATE_LIMITED', 'Publishing the view too often.', { retryAfterSeconds: 5 });
    const { id } = parseOr400(LinkParams, req.params);
    const l = live.owned(ctx.sessionId, id);
    live.publish(l, parseOr400(LiveViewBody, req.body));
    return reply.code(204).send();
  });

  /** Exactly what get_view returns to the agent, plus the activity feed (the Agent's-eye view). */
  app.get('/api/v1/live-links/:id/agent-view', async (req, reply) => {
    const ctx = s.sessions.requireRead(req);
    const { id } = parseOr400(LinkParams, req.params);
    const l = live.owned(ctx.sessionId, id);
    const out = agentView(s, l);
    return reply.header('Cache-Control', 'no-store').send({ ...out, activity: l.activity, lastAgentAt: l.lastAgentAt ? new Date(l.lastAgentAt).toISOString() : null, expiresAt: new Date(l.expiresAt).toISOString() });
  });

  /** Server-sent events: the agent's drawings and requests, pushed to the person's tab as they happen. */
  app.get('/api/v1/live-links/:id/events', async (req, reply) => {
    const ctx = s.sessions.requireRead(req);
    const { id } = parseOr400(LinkParams, req.params);
    const l = live.owned(ctx.sessionId, id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 3000\n\n`);
    const send = (e: LiveEvent) => {
      res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      if (e.type === 'ended') res.end();
    };
    const off = live.subscribe(l, send);
    const ping = setInterval(() => res.write(`: ping\n\n`), 20_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      off();
    });
  });
}
