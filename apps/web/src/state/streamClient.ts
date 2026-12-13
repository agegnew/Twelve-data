import { noteDelta } from '../chart/exchangeLatency.ts';
import { PROTOCOL_VERSION, type ServerMessage } from '@trace/contracts';
import type { SeriesStore } from './marketStore.ts';

export type StreamState = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** Heartbeat interval assumed until the server's hello states its own. */
const DEFAULT_HEARTBEAT_MS = 10_000;
/** A connection that has been silent this many heartbeat intervals is treated as dead. */
const STALL_FACTOR = 2.5;
/** A resync that got no series.snapshot within this time may be asked for again. */
export const RESYNC_RETRY_MS = 3000;
/**
 * A subscribe the server refused with RATE_LIMITED (the shared budget for opening new series, counted per minute) is
 * asked again after this long, plus up to REFUSED_RETRY_JITTER_MS so tabs behind one address do not retry together.
 */
export const REFUSED_RETRY_MS = 60_000;
export const REFUSED_RETRY_JITTER_MS = 5000;

/** A request the server refused, with the series it was about (empty when the server could not tie it to one). */
export interface StreamError {
  code: string;
  message: string;
  seriesKeys: string[];
  /** The refused request was this client's own automatic retry, not one the person caused. */
  automatic: boolean;
  /** The refused series will be asked for again automatically. */
  retrying: boolean;
}

interface SubscribeRequest {
  seriesKeys: string[];
  automatic: boolean;
}

/**
 * Browser side of /api/v1/stream. Tracks the connection epoch and the exact next seq; a gap, a new epoch or a
 * delta that does not chain from the store's revision triggers a resync rather than a guess. One resync per series
 * is outstanding at a time. A connection that stops delivering anything, heartbeats included, is dropped and
 * reconnected, because a half-open socket may never report its own close. Reconnects with jittered backoff and
 * resubscribes from the workspace's intended series.
 */
export class StreamClient {
  private ws: WebSocket | null = null;
  private connectionId: string | null = null;
  private lastSeq = 0;
  private backoff = 1000;
  private timer: number | null = null;
  private watchdog: number | null = null;
  private closedByUs = false;
  private everOpened = false;
  private reqCounter = 0;
  private heartbeatMs = DEFAULT_HEARTBEAT_MS;
  private wanted = new Map<string, SeriesStore>();
  /** When a resync was last asked for, per series, until its series.snapshot arrives. */
  private resyncSentAt = new Map<string, number>();
  /**
   * Series of the subscribe requests sent on this connection, so a refusal the server could not tie to one series can
   * still say which request it concerns. Kept after a refusal: one request can be refused for several of its series.
   */
  private subscribeRequests = new Map<string, SubscribeRequest>();
  /** Series the server refused to open, until they open; a rate-limited one has a retry timer. */
  private refused = new Set<string>();
  private retryTimers = new Map<string, number>();
  private listening = false;
  state: StreamState = 'closed';
  lastMessageAt = 0;

  constructor(
    private readonly onState: (s: StreamState) => void,
    private readonly onStatus: (seriesKey: string) => void,
    /** A subscribe the server refused (for example the shared credit budget for opening new series). */
    private readonly onError: (e: StreamError) => void = () => {},
    /** A series the server had refused to open is open now (a retry or a reconnect got it). */
    private readonly onOpened: (seriesKey: string) => void = () => {},
  ) {}

  start() {
    this.closedByUs = false;
    this.listen(true);
    this.connect();
  }

  stop() {
    this.closedByUs = true;
    this.listen(false);
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = null;
    this.stopWatchdog();
    this.clearRetries();
    this.ws?.close();
  }

  watch(store: SeriesStore) {
    this.wanted.set(store.seriesKey, store);
    this.send('subscribe', [store.seriesKey]);
  }

  unwatch(seriesKey: string) {
    this.resyncSentAt.delete(seriesKey);
    this.forgetRefusal(seriesKey);
    if (this.wanted.delete(seriesKey)) this.send('unsubscribe', [seriesKey]);
  }

  private setState(s: StreamState) {
    this.state = s;
    this.onState(s);
  }

  private send(type: 'subscribe' | 'unsubscribe' | 'resync', seriesKeys: string[], automatic = false): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.connectionId) return false;
    this.reqCounter += 1;
    const requestId = `req_ws_${this.reqCounter}`;
    if (type === 'subscribe') {
      this.subscribeRequests.set(requestId, { seriesKeys, automatic });
      // Only the latest few can still be answered; keep the map small.
      if (this.subscribeRequests.size > 20) this.subscribeRequests.delete(this.subscribeRequests.keys().next().value!);
    }
    this.ws.send(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId, type, payload: { seriesKeys } }));
    return true;
  }

  /** Asks for a rate-limited series again once, after about a minute, while it is still wanted and still refused. */
  private scheduleRetry(seriesKey: string) {
    if (this.retryTimers.has(seriesKey)) return;
    const delay = REFUSED_RETRY_MS + Math.random() * REFUSED_RETRY_JITTER_MS;
    this.retryTimers.set(
      seriesKey,
      window.setTimeout(() => {
        this.retryTimers.delete(seriesKey);
        // Not sent while disconnected: the next hello subscribes every wanted series anyway.
        if (this.wanted.has(seriesKey) && this.refused.has(seriesKey)) this.send('subscribe', [seriesKey], true);
      }, delay),
    );
  }

  private forgetRefusal(seriesKey: string) {
    this.refused.delete(seriesKey);
    const t = this.retryTimers.get(seriesKey);
    if (t !== undefined) window.clearTimeout(t);
    this.retryTimers.delete(seriesKey);
  }

  private clearRetries() {
    for (const t of this.retryTimers.values()) window.clearTimeout(t);
    this.retryTimers.clear();
  }

  /** The server answered for this series (a status or a snapshot): any earlier refusal of it is over. */
  private opened(seriesKey: string) {
    if (!this.refused.has(seriesKey)) return;
    this.forgetRefusal(seriesKey);
    this.onOpened(seriesKey);
  }

  private connect() {
    this.timer = null;
    this.setState(this.everOpened ? 'reconnecting' : 'connecting');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/v1/stream`);
    this.ws = ws;
    this.lastMessageAt = Date.now();
    ws.onmessage = (ev) => this.onMessage(String(ev.data));
    ws.onclose = () => {
      if (this.ws === ws) this.dropped();
    };
    this.startWatchdog();
  }

  /** The connection is gone (closed, or declared dead by the watchdog): mark every series for resync and reconnect. */
  private dropped() {
    this.ws = null;
    this.connectionId = null;
    this.resyncSentAt.clear();
    this.subscribeRequests.clear();
    // The next hello subscribes every wanted series, refused ones included, so no separate retry is needed.
    this.clearRetries();
    this.stopWatchdog();
    if (this.closedByUs) {
      this.setState('closed');
      return;
    }
    for (const s of this.wanted.values()) s.pendingResync = true;
    this.setState('reconnecting');
    const delay = this.backoff + Math.random() * 500;
    this.backoff = Math.min(this.backoff * 2, 20_000);
    this.timer = window.setTimeout(() => this.connect(), delay);
  }

  private startWatchdog() {
    this.stopWatchdog();
    this.watchdog = window.setInterval(this.checkAlive, 1000);
  }

  private stopWatchdog() {
    if (this.watchdog !== null) window.clearInterval(this.watchdog);
    this.watchdog = null;
  }

  /** Drops a connection that has delivered nothing (not even a heartbeat) for STALL_FACTOR heartbeat intervals. */
  private checkAlive = () => {
    const ws = this.ws;
    if (!ws || Date.now() - this.lastMessageAt <= STALL_FACTOR * this.heartbeatMs) return;
    // On a half-open socket even the close handshake can hang, so detach first and reconnect without waiting for it.
    ws.onmessage = null;
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Already closing.
    }
    this.dropped();
  };

  private onOnline = () => {
    // The network came back: retry now instead of waiting out the backoff.
    if (this.timer === null || this.closedByUs) return;
    window.clearTimeout(this.timer);
    this.backoff = 1000;
    this.connect();
  };

  private onVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.checkAlive();
  };

  private listen(on: boolean) {
    if (on === this.listening || typeof window.addEventListener !== 'function') return;
    this.listening = on;
    const method = on ? 'addEventListener' : 'removeEventListener';
    window[method]('online', this.onOnline);
    if (typeof document !== 'undefined') document[method]('visibilitychange', this.onVisible);
  }

  /** Asks the server for a full snapshot of these series, unless one was asked for recently and is still on its way. */
  private requestResync(seriesKeys: string[]) {
    const now = Date.now();
    const due = seriesKeys.filter((k) => now - (this.resyncSentAt.get(k) ?? Number.NEGATIVE_INFINITY) >= RESYNC_RETRY_MS);
    if (!due.length || !this.send('resync', due)) return;
    for (const k of due) this.resyncSentAt.set(k, now);
  }

  private resyncAll() {
    for (const s of this.wanted.values()) s.pendingResync = true;
    this.requestResync([...this.wanted.keys()]);
  }

  private onMessage(raw: string) {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }
    if (msg.protocolVersion !== PROTOCOL_VERSION) return;
    this.lastMessageAt = Date.now();

    if (msg.type === 'hello') {
      // New epoch: never carry the previous connection's sequence across.
      this.connectionId = msg.connectionId;
      this.lastSeq = msg.seq;
      this.backoff = 1000;
      this.everOpened = true;
      const hb = msg.payload.heartbeatIntervalMs;
      this.heartbeatMs = Number.isFinite(hb) && hb > 0 ? hb : DEFAULT_HEARTBEAT_MS;
      this.setState('open');
      if (this.wanted.size && this.send('subscribe', [...this.wanted.keys()])) {
        // A subscribe answers with a full snapshot, which is the resync every pending series is waiting for.
        const now = Date.now();
        for (const s of this.wanted.values()) if (s.pendingResync) this.resyncSentAt.set(s.seriesKey, now);
      }
      return;
    }
    if (msg.connectionId !== this.connectionId) return;
    if (msg.seq !== this.lastSeq + 1) {
      this.lastSeq = msg.seq;
      this.resyncAll();
      return;
    }
    this.lastSeq = msg.seq;

    const store = msg.seriesKey ? this.wanted.get(msg.seriesKey) : undefined;
    switch (msg.type) {
      case 'series.snapshot':
        if (store && msg.nextRevision) {
          store.applySnapshot(msg.payload.series, msg.payload.bars, msg.nextRevision);
          this.resyncSentAt.delete(store.seriesKey);
          this.opened(store.seriesKey);
        }
        break;
      case 'bars.delta':
        if (store && msg.baseRevision && msg.nextRevision) {
          if (msg.payload.sourceTime !== undefined && msg.payload.sentAt !== undefined) noteDelta(store.seriesKey, msg.payload.sourceTime, msg.payload.sentAt);
          const ok = store.applyDelta(msg.baseRevision, msg.nextRevision, msg.payload.upserts, msg.payload.removedBarIds);
          // Every delta fails while a resync is pending; ask once, not once per delta.
          if (!ok) this.requestResync([store.seriesKey]);
        }
        break;
      case 'feed.status':
        if (store) {
          store.setStatus(msg.payload);
          this.opened(store.seriesKey);
          this.onStatus(store.seriesKey);
        }
        break;
      case 'resync.required':
        if (store) {
          store.pendingResync = true;
          this.requestResync([store.seriesKey]);
        } else this.resyncAll();
        break;
      case 'error': {
        const requestId = msg.payload.requestId;
        const request = requestId ? this.subscribeRequests.get(requestId) : undefined;
        // A per-series refusal names its series; one that does not (an older server) concerns the whole request. The
        // request's other series are not blamed for a named refusal, and its mapping stays for any further refusal.
        const seriesKeys = (msg.seriesKey ? [msg.seriesKey] : (request?.seriesKeys ?? [])).filter((k) => this.wanted.has(k));
        // Only a refused subscribe is retried, and only for a rate limit (it clears with time); never a tight loop.
        const retrying = !!request && msg.payload.code === 'RATE_LIMITED' && seriesKeys.length > 0;
        if (request) {
          for (const k of seriesKeys) {
            this.refused.add(k);
            if (retrying) this.scheduleRetry(k);
          }
        }
        this.onError({ code: msg.payload.code, message: msg.payload.message, seriesKeys, automatic: request?.automatic ?? false, retrying });
        break;
      }
      default:
        break;
    }
  }
}
