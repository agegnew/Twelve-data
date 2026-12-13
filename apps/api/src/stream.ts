import { type Bar, ClientMessage, MAX_STREAM_SUBSCRIPTIONS, PROTOCOL_VERSION, type ServerMessage } from '@trace/contracts';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { SessionService } from './auth.ts';
import { ApiError } from './errors.ts';
import { newId } from './ids.ts';
import type { MarketRegistry } from './market/registry.ts';
import type { DeltaReason, SeriesBuffer, SeriesDelta, SeriesEvent } from './market/seriesBuffer.ts';
import { seriesCreditBudget } from './routes.ts';

const HEARTBEAT_MS = 10_000;
const SNAPSHOT_BARS = 1500;
const HIGH_WATER = 2 * 1024 * 1024;
const LOW_WATER = 256 * 1024;
/** A socket whose send buffer stays above this for HARD_STALL_MS is terminated at once. */
const MAX_BUFFERED = 8 * 1024 * 1024;
const HARD_STALL_MS = 5_000;
/**
 * A socket that is not reading: its send buffer stays above HIGH_WATER, or above LOW_WATER while a snapshot waits for
 * it to drain, for STALL_MS. Backpressure keeps such a buffer far below MAX_BUFFERED, so this is what ends it; its
 * subscriptions would otherwise keep their series watched (and polled) for nobody.
 */
const STALL_MS = 45_000;
/**
 * Snapshots a client asks for (resync, repeated subscribe, or unsubscribe then subscribe) go out at most once per
 * second per series and connection; a later request waits for the next slot. The browser re-asks only after 3 s.
 */
const CLIENT_SNAPSHOT_GAP_MS = 1_000;
/**
 * Snapshots a client asks for (the first snapshot of a new subscription, a resync, a repeated subscribe) also share one
 * budget per connection, across all series: a token bucket refilled at 2 per second that holds 5, so the resubscribe
 * of up to 5 series after hello still goes out at once, but cycling unsubscribe/subscribe over many loaded series
 * costs at most about 2 snapshots a second. Rebases the server starts itself (new history, a dropped chain) are exempt.
 */
const CLIENT_SNAPSHOT_INTERVAL_MS = 500;
const CLIENT_SNAPSHOT_BURST = 5;
const MAX_MESSAGE_BYTES = 8 * 1024;
/** Inbound frames per connection: a token bucket refilled at 20 per second that holds at most 40. */
const MESSAGES_PER_SEC = 20;
const MESSAGE_BURST = 40;
/** At most one bars.delta per series per frame (~60 per second); everything in between is merged. */
const FRAME_MS = 16;
const DRAIN_CHECK_MS = 250;

const REASON_RANK: Record<DeltaReason, number> = { live: 0, backfill: 1, reconciliation: 2, correction: 3 };

type Distribute<T> = T extends ServerMessage ? Omit<T, 'protocolVersion' | 'connectionId' | 'seq'> : never;

/** Deltas received since the last frame, merged into one that chains from the first base to the last revision. */
interface PendingDelta {
  baseRevision: string;
  nextRevision: string;
  reason: DeltaReason;
  upserts: Map<string, Bar>;
  removed: Set<string>;
  /** Newest exchange event time folded into this frame (latency meter). */
  sourceTimeMs?: number;
}

interface Subscription {
  buffer: SeriesBuffer;
  unsubscribe: () => void;
  needsRebase: boolean;
  /** The waiting snapshot was asked for by the client (paced and counted); false for a rebase the server needs. */
  requested: boolean;
  pending: PendingDelta | null;
  /** A snapshot the client asked for is not sent before this instant (0: no wait). */
  holdUntil: number;
}

/**
 * Browser stream: /api/v1/stream. Session cookie + Origin are checked on upgrade. Every server frame advances a
 * connection-local seq; deltas chain by baseRevision.
 *
 * Per connection, deltas are coalesced: the first delta after a quiet frame goes out at once, later ones within the
 * same 16 ms frame are merged (upserts by bar id, last version wins) and sent as one delta from the first base revision
 * to the last next revision. Every upsert carries the bar's full aggregated OHLC, so merging never loses a high or a
 * low. Pending state is one map per series, bounded by the bars touched in a frame. A slow consumer is not queued
 * without bound: deltas are dropped and the series is rebased with a fresh snapshot once the socket drains.
 *
 * Client requests cannot amplify that: a resync or repeated subscribe only marks the series for a rebase, so however
 * many arrive, at most one snapshot per series goes out per CLIENT_SNAPSHOT_GAP_MS, all requested snapshots of the
 * connection share a token bucket (CLIENT_SNAPSHOT_INTERVAL_MS, CLIENT_SNAPSHOT_BURST), and nothing goes out before
 * the socket has drained below LOW_WATER. Inbound frames are rate limited per connection (close 1008 when exceeded),
 * and a socket that stops reading is terminated (STALL_MS, or HARD_STALL_MS above MAX_BUFFERED); one that drains
 * below LOW_WATER is reading, so its stall window starts over.
 *
 * Subscribing to a curated Twelve Data series whose first load it would start spends a credit, so it is charged to the
 * same per-session and per-address budget as GET /api/v1/series (routes.ts seriesCreditBudget); a series that is
 * loaded, or already loading, costs nothing. A refusal is an error frame with code RATE_LIMITED, and the connection
 * stays open. Errors about one series of a request (refused, unknown, over the subscription cap) carry its seriesKey.
 */
export function registerStream(app: FastifyInstance, sessions: SessionService, market: MarketRegistry): void {
  app.get('/api/v1/stream', { websocket: true }, (socket: WebSocket, req) => {
    const session = sessions.originAllowed(req) ? sessions.resolve(req) : null;
    const authorized = session !== null;
    const address = req.ip;
    const connectionId = newId('conn');
    let seq = 0;
    let heartbeat: NodeJS.Timeout | undefined;
    let flushTimer: NodeJS.Timeout | null = null;
    let lastFlushAt = 0;
    let closed = false;
    let stallTimer: NodeJS.Timeout | null = null;
    let stalledSince: number | null = null;
    let stallDeadline = 0;
    let holdTimer: NodeJS.Timeout | null = null;
    let holdTimerAt = Number.POSITIVE_INFINITY;
    let tokens = MESSAGE_BURST;
    let tokensAt = Date.now();
    let limited = false;
    /** Requested-snapshot budget as a theoretical arrival time (GCRA form of a token bucket; integer milliseconds). */
    let snapshotTat = 0;
    const subs = new Map<string, Subscription>();
    /** When this connection last sent each series a snapshot (servable keys only, so bounded by the catalog). */
    const lastSnapshotAt = new Map<string, number>();

    const send = (msg: Distribute<ServerMessage>) => {
      if (socket.readyState !== socket.OPEN) return;
      // Below LOW_WATER before this frame: the client has been reading, so a stall window starts over. (A slow reader
      // with several snapshots waiting gets the next one as soon as it drains, before any stall check could see it.)
      if (socket.bufferedAmount < LOW_WATER) stalledSince = null;
      seq += 1;
      socket.send(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, connectionId, seq, ...msg }));
      checkStalled();
    };
    const sendError = (requestId: string | null, code: string, message: string, seriesKey: string | null = null) =>
      send({ type: 'error', seriesKey, baseRevision: null, nextRevision: null, payload: { requestId, code, message } });

    // Handlers are attached synchronously, before any asynchronous work (fastify-websocket requirement).
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      // A refused connection is already closing; nothing it sends may open series (or spend credits).
      if (!authorized || limited) return;
      if (!takeToken()) {
        limited = true;
        sendError(null, 'RATE_LIMITED', `More than ${MESSAGES_PER_SEC} messages per second; reconnect and send fewer.`);
        socket.close(1008, 'message rate limit');
        return;
      }
      if (isBinary || data.length > MAX_MESSAGE_BYTES) {
        sendError(null, 'INVALID_REQUEST', 'Message too large or binary.');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        sendError(null, 'INVALID_REQUEST', 'Malformed JSON.');
        return;
      }
      const r = ClientMessage.safeParse(parsed);
      if (!r.success) {
        const requestId = typeof (parsed as { requestId?: unknown })?.requestId === 'string' ? String((parsed as { requestId: string }).requestId).slice(0, 128) : null;
        sendError(requestId, 'INVALID_REQUEST', 'Message does not match protocol version 1.');
        return;
      }
      const msg = r.data;
      for (const key of msg.payload.seriesKeys) {
        if (msg.type === 'unsubscribe') {
          subs.get(key)?.unsubscribe();
          subs.delete(key);
          market.touch(key);
          continue;
        }
        const existing = subs.get(key);
        if (existing) {
          // resync, or a repeated subscribe: a fresh snapshot supersedes anything pending. It goes out at the next
          // frame once the socket has drained, no sooner than CLIENT_SNAPSHOT_GAP_MS after the last one and within the
          // connection's snapshot budget, so any number of requests costs at most one snapshot per second. A rebase
          // the server already needs answers it too (and is not counted).
          existing.pending = null;
          if (!existing.needsRebase) {
            existing.needsRebase = true;
            existing.requested = true;
          }
          if (existing.requested) existing.holdUntil = Math.max(existing.holdUntil, clientSnapshotSlot(key));
          scheduleFlush();
          continue;
        }
        if (msg.type === 'resync') {
          if (!market.knows(key)) sendError(msg.requestId, 'NOT_FOUND', `Unknown series ${key}.`, key);
          continue;
        }
        if (subs.size >= MAX_STREAM_SUBSCRIPTIONS) {
          sendError(msg.requestId, 'RATE_LIMITED', `At most ${MAX_STREAM_SUBSCRIPTIONS} series per connection.`, key);
          continue;
        }
        const refusal = chargeFirstLoad(key);
        if (refusal) {
          sendError(msg.requestId, 'RATE_LIMITED', refusal, key);
          continue;
        }
        // Only servable (curated or synthetic) series are created; history loads in the background and arrives as a
        // fresh series.snapshot (rebase) when ready.
        const buffer = market.open(key);
        if (!buffer) {
          sendError(msg.requestId, 'NOT_FOUND', `Unknown series ${key}.`, key);
          continue;
        }
        // Snapshot and listener registration happen in the same synchronous turn: no delta can fall between them.
        // A socket that has not drained gets the snapshot once it has (deltas wait for it); a series this connection
        // just had a snapshot of (unsubscribe then subscribe), or one beyond the connection's snapshot budget, waits
        // for its slot.
        const entry: Subscription = { buffer, unsubscribe: () => {}, needsRebase: false, requested: false, pending: null, holdUntil: clientSnapshotSlot(key) };
        const t = Date.now();
        if (socket.bufferedAmount < LOW_WATER && t >= entry.holdUntil && snapshotBudgetAt(t) <= t) {
          takeSnapshotBudget(t);
          sendSnapshot(entry);
        } else {
          entry.needsRebase = true;
          entry.requested = true;
        }
        subs.set(key, entry);
        entry.unsubscribe = buffer.subscribe((e) => onSeriesEvent(entry, e));
        send({ type: 'feed.status', seriesKey: key, baseRevision: buffer.revision, nextRevision: buffer.revision, payload: buffer.status });
        if (entry.needsRebase) scheduleFlush();
      }
    });

    /** Earliest instant a snapshot the client asked for may go out for this series (0 when it may go now). */
    function clientSnapshotSlot(key: string): number {
      const last = lastSnapshotAt.get(key);
      return last === undefined ? 0 : last + CLIENT_SNAPSHOT_GAP_MS;
    }

    /** Earliest instant the connection's requested-snapshot budget has a token (at or before t: one is free now). */
    function snapshotBudgetAt(t: number): number {
      return Math.max(snapshotTat, t) - (CLIENT_SNAPSHOT_BURST - 1) * CLIENT_SNAPSHOT_INTERVAL_MS;
    }

    function takeSnapshotBudget(t: number) {
      snapshotTat = Math.max(snapshotTat, t) + CLIENT_SNAPSHOT_INTERVAL_MS;
    }

    /**
     * Subscribing to a curated Twelve Data series whose first load this would start spends a credit: charge it to the
     * shared per-session and per-address budget, like GET /api/v1/series. A series that is loaded or already loading,
     * or a symbol the provider already refused, costs nothing (MarketRegistry.needsFirstLoad). Returns the refusal
     * message, or null when the subscription may go ahead.
     */
    function chargeFirstLoad(key: string): string | null {
      if (!session || !market.needsFirstLoad(key)) return null;
      try {
        seriesCreditBudget(market).take(session.sessionId, address);
        return null;
      } catch (err) {
        return err instanceof ApiError ? err.message : 'Too many new series; try again later.';
      }
    }

    function takeToken(): boolean {
      const t = Date.now();
      tokens = Math.min(MESSAGE_BURST, tokens + (Math.max(0, t - tokensAt) / 1000) * MESSAGES_PER_SEC);
      tokensAt = t;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    }

    /** How long the send buffer may stay at its current level, or null when the socket is keeping up. */
    function stallLimitMs(): number | null {
      const b = socket.bufferedAmount;
      if (b > MAX_BUFFERED) return HARD_STALL_MS;
      if (b > HIGH_WATER) return STALL_MS;
      if (b > LOW_WATER) for (const s of subs.values()) if (s.needsRebase) return STALL_MS;
      return null;
    }

    /**
     * Terminates a socket that is not reading (see STALL_MS / HARD_STALL_MS). Checked after every send (heartbeats
     * included), at every flush and drain check, and when its own deadline passes; a socket seen keeping up starts over.
     */
    function checkStalled() {
      if (closed) return;
      const limit = stallLimitMs();
      if (limit === null) {
        stalledSince = null;
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = null;
        return;
      }
      const t = Date.now();
      if (stalledSince === null) stalledSince = t;
      const deadline = stalledSince + limit;
      if (t >= deadline) {
        socket.terminate();
        return;
      }
      if (stallTimer && stallDeadline === deadline) return;
      if (stallTimer) clearTimeout(stallTimer);
      stallDeadline = deadline;
      stallTimer = setTimeout(() => {
        stallTimer = null;
        checkStalled();
      }, deadline - t);
    }

    /** Runs a flush at `at` for snapshots that wait for their slot (separate from the frame timer, which it never delays). */
    function wakeAt(at: number) {
      if (closed || at >= holdTimerAt) return;
      if (holdTimer) clearTimeout(holdTimer);
      holdTimerAt = at;
      holdTimer = setTimeout(
        () => {
          holdTimer = null;
          holdTimerAt = Number.POSITIVE_INFINITY;
          scheduleFlush();
        },
        Math.max(0, at - Date.now()),
      );
    }

    const cleanup = () => {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (flushTimer) clearTimeout(flushTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (holdTimer) clearTimeout(holdTimer);
      flushTimer = null;
      stallTimer = null;
      holdTimer = null;
      for (const [key, s] of subs) {
        s.unsubscribe();
        market.touch(key);
      }
      subs.clear();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    function sendSnapshot(entry: Subscription) {
      const buffer = entry.buffer;
      entry.pending = null;
      entry.needsRebase = false;
      entry.requested = false;
      entry.holdUntil = 0;
      lastSnapshotAt.set(buffer.seriesKey, Date.now());
      const bars = buffer.current();
      send({
        type: 'series.snapshot',
        seriesKey: buffer.seriesKey,
        baseRevision: null,
        nextRevision: buffer.revision,
        payload: { series: { ...buffer.identity }, bars: bars.slice(-SNAPSHOT_BARS) as Bar[], reasons: bars.length > SNAPSHOT_BARS ? ['OLDER_BARS_VIA_REST'] : [] },
      });
    }

    function onSeriesEvent(entry: Subscription, e: SeriesEvent) {
      if (socket.readyState !== socket.OPEN) return;
      const buffer = entry.buffer;
      if (e.type === 'status') {
        send({ type: 'feed.status', seriesKey: buffer.seriesKey, baseRevision: buffer.revision, nextRevision: buffer.revision, payload: e.status });
        return;
      }
      if (e.type === 'rebase') {
        // The server's own rebase (new history): not paced or counted, and it answers any snapshot the client asked for.
        if (socket.bufferedAmount > HIGH_WATER) {
          entry.pending = null;
          entry.needsRebase = true;
          entry.requested = false;
          entry.holdUntil = 0;
          scheduleFlush();
        } else {
          sendSnapshot(entry);
        }
        return;
      }
      if (entry.needsRebase) {
        scheduleFlush();
        return;
      }
      queueDelta(entry, e.delta);
    }

    function queueDelta(entry: Subscription, d: SeriesDelta) {
      const p = entry.pending;
      if (!p) {
        entry.pending = { baseRevision: d.baseRevision, nextRevision: d.nextRevision, reason: d.reason, upserts: new Map(d.upserts.map((b) => [b.id, b])), removed: new Set(d.removedBarIds), ...(d.sourceTimeMs !== undefined ? { sourceTimeMs: d.sourceTimeMs } : {}) };
      } else if (p.nextRevision !== d.baseRevision) {
        // The chain broke (should not happen: buffers emit in revision order). Never guess: rebase.
        entry.pending = null;
        entry.needsRebase = true;
      } else {
        for (const b of d.upserts) {
          p.removed.delete(b.id);
          p.upserts.set(b.id, b);
        }
        for (const id of d.removedBarIds) {
          p.upserts.delete(id);
          p.removed.add(id);
        }
        p.nextRevision = d.nextRevision;
        if (REASON_RANK[d.reason] > REASON_RANK[p.reason]) p.reason = d.reason;
        if (d.sourceTimeMs !== undefined && (p.sourceTimeMs === undefined || d.sourceTimeMs > p.sourceTimeMs)) p.sourceTimeMs = d.sourceTimeMs;
      }
      scheduleFlush();
    }

    function scheduleFlush() {
      if (flushTimer || closed) return;
      const wait = lastFlushAt + FRAME_MS - Date.now();
      if (wait <= 0) {
        flush();
        return;
      }
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flush();
      }, wait);
    }

    function flush() {
      if (socket.readyState !== socket.OPEN) return;
      lastFlushAt = Date.now();
      let waitingForDrain = false;
      for (const entry of subs.values()) {
        if (entry.needsRebase) {
          // A requested snapshot waits for its series' slot and for the connection's budget; a server rebase does not.
          const at = entry.requested ? Math.max(entry.holdUntil, snapshotBudgetAt(lastFlushAt)) : entry.holdUntil;
          if (lastFlushAt < at) wakeAt(at);
          else if (socket.bufferedAmount < LOW_WATER) {
            if (entry.requested) takeSnapshotBudget(lastFlushAt);
            sendSnapshot(entry);
          } else waitingForDrain = true;
          continue;
        }
        const p = entry.pending;
        if (!p) continue;
        entry.pending = null;
        if (socket.bufferedAmount > HIGH_WATER) {
          entry.needsRebase = true; // stop queueing; the chain is broken and must be rebased (the server's own rebase)
          entry.requested = false;
          waitingForDrain = true;
          continue;
        }
        send({
          type: 'bars.delta',
          seriesKey: entry.buffer.seriesKey,
          baseRevision: p.baseRevision,
          nextRevision: p.nextRevision,
          // sourceTime / sentAt: exchange event time of the newest trade in this frame and the server's send time
          // (ms since epoch), for the browser's exchange-to-screen latency meter. Absent for polled sources.
          payload: { upserts: [...p.upserts.values()], removedBarIds: [...p.removed], reason: p.reason, ...(p.sourceTimeMs !== undefined ? { sourceTime: p.sourceTimeMs, sentAt: Date.now() } : {}) },
        });
      }
      if (waitingForDrain && !flushTimer && !closed) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          flush();
        }, DRAIN_CHECK_MS);
      }
      checkStalled();
    }

    if (!authorized) {
      sendError(null, 'AUTH_REQUIRED', 'A valid session and origin are required.');
      socket.close(4401, 'auth required');
      return;
    }
    send({ type: 'hello', seriesKey: null, baseRevision: null, nextRevision: null, payload: { heartbeatIntervalMs: HEARTBEAT_MS, maxSubscriptions: MAX_STREAM_SUBSCRIPTIONS } });
    heartbeat = setInterval(() => send({ type: 'heartbeat', seriesKey: null, baseRevision: null, nextRevision: null, payload: { serverTime: new Date().toISOString() } }), HEARTBEAT_MS);
  });
}
