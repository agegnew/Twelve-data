import { normalizeDecimal } from './bars.ts';

const WS_URL = 'wss://ws.twelvedata.com/v1/quotes/price';
const HEARTBEAT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 15_000;
const UNSUPPORTED_RETRY_MS = 15 * 60_000;

/** The subset of a WebSocket this adapter needs (lets tests inject a fake). */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((data: string) => void) | null;
  onclose: (() => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

/** Wraps the runtime's WebSocket (Node 22+ global). Null when the runtime has none: Trace then polls REST. */
export function defaultSocketFactory(): SocketFactory | null {
  if (typeof WebSocket === 'undefined') return null;
  return (url) => {
    const ws = new WebSocket(url);
    const like: SocketLike = {
      send: (d) => ws.send(d),
      close: () => ws.close(),
      onopen: null,
      onmessage: null,
      onclose: null,
    };
    ws.onopen = () => like.onopen?.();
    ws.onmessage = (ev) => like.onmessage?.(typeof ev.data === 'string' ? ev.data : String(ev.data));
    ws.onerror = () => {
      /* close follows */
    };
    ws.onclose = () => like.onclose?.();
    return like;
  };
}

export type SocketState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'unsupported';

export interface PriceSocketEvents {
  onPrice(symbol: string, price: string, tMs: number): void;
  /** The socket's ability to stream this symbol changed (subscribed, refused, connection lost or refused). */
  onSymbolState(symbol: string): void;
  /** A dropped connection is back: callers backfill the gap from REST. */
  onReconnected(): void;
}

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

/**
 * One Twelve Data price WebSocket for the whole server (the free plan allows a single connection), subscribed to
 * exactly the symbols someone is watching. A key the stream refuses marks the socket unsupported and symbols poll
 * REST instead; the handshake is retried every 15 minutes, and symbols keep polling while that retry is in flight.
 * The demo key can never stream, so it is not retried. A connection that drops after opening reconnects with
 * jittered backoff and resubscribes.
 */
export class TdPriceSocket {
  state: SocketState = 'idle';
  private ws: SocketLike | null = null;
  private desired = new Set<string>();
  private streaming = new Set<string>();
  private refused = new Map<string, string>();
  private heartbeat: NodeJS.Timeout | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 2000;
  private retryUnsupportedAt = 0;
  /** A handshake retry after a refusal is in flight: symbols keep polling until it actually opens. */
  private retrying = false;
  private everOpened = false;
  private stopped = false;
  lastReason: string | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly factory: SocketFactory | null,
    private readonly events: PriceSocketEvents,
    private readonly log: Log,
    private readonly now: () => number = Date.now,
  ) {
    if (!factory) {
      this.state = 'unsupported';
      this.lastReason = 'This runtime has no WebSocket client';
      this.retryUnsupportedAt = Number.POSITIVE_INFINITY;
    }
  }

  /** True when ticks for this symbol arrive over the socket. */
  isStreaming(symbol: string): boolean {
    return this.state === 'open' && this.streaming.has(symbol);
  }

  /**
   * True when the symbol must be polled: the key cannot stream at all (including while a retry handshake after a
   * refusal is in flight), or the stream refused this symbol.
   */
  mustPoll(symbol: string): boolean {
    return this.state === 'unsupported' || this.retrying || this.refused.has(symbol);
  }

  refusalReason(symbol: string): string | null {
    return this.refused.get(symbol) ?? (this.state === 'unsupported' || this.retrying ? this.lastReason : null);
  }

  /** Declares the symbols that should stream now; subscribes and unsubscribes the difference. */
  setDesired(symbols: Iterable<string>): void {
    if (this.stopped) return;
    const next = new Set(symbols);
    const added = [...next].filter((s) => !this.desired.has(s) && !this.refused.has(s));
    const removed = [...this.desired].filter((s) => !next.has(s));
    this.desired = next;
    if (this.state === 'unsupported') {
      if (next.size > 0 && this.now() >= this.retryUnsupportedAt) {
        this.retrying = true;
        this.connect();
      }
      return;
    }
    if (next.size === 0) {
      if (this.state === 'open' || this.state === 'connecting') this.close();
      return;
    }
    if (this.state === 'idle') {
      this.connect();
      return;
    }
    if (this.state !== 'open') return;
    if (removed.length) {
      this.sendAction('unsubscribe', removed);
      for (const s of removed) this.streaming.delete(s);
      for (const s of removed) this.events.onSymbolState(s);
    }
    if (added.length) this.sendAction('subscribe', added);
  }

  stop(): void {
    this.stopped = true;
    this.close();
  }

  private close(): void {
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    this.streaming.clear();
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      ws.close();
    }
    if (this.retrying) {
      // Nobody needs the stream any more while a retry was in flight: the key is still known to be refused.
      this.retrying = false;
      this.state = 'unsupported';
    }
    if (this.state !== 'unsupported') this.state = 'idle';
  }

  private clearTimers(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeat = this.connectTimer = this.reconnectTimer = null;
  }

  private sendAction(action: 'subscribe' | 'unsubscribe', symbols: string[]): void {
    try {
      this.ws?.send(JSON.stringify({ action, params: { symbols: symbols.join(',') } }));
    } catch {
      /* the close handler deals with a dead socket */
    }
  }

  private connect(): void {
    if (!this.factory || this.stopped) return;
    this.clearTimers();
    const wasReconnect = this.everOpened;
    this.state = wasReconnect ? 'reconnecting' : 'connecting';
    let opened = false;
    let ws: SocketLike;
    try {
      ws = this.factory(`${WS_URL}?apikey=${encodeURIComponent(this.apiKey.trim() || 'demo')}`);
    } catch {
      this.markUnsupported('The price stream could not be opened');
      return;
    }
    this.ws = ws;
    this.connectTimer = setTimeout(() => {
      if (!opened) {
        ws.onclose = null;
        ws.close();
        this.ws = null;
        this.markUnsupported('The price stream did not answer');
      }
    }, CONNECT_TIMEOUT_MS);
    this.connectTimer.unref?.();
    ws.onopen = () => {
      opened = true;
      this.everOpened = true;
      this.retrying = false;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.state = 'open';
      this.backoffMs = 2000;
      this.lastReason = null;
      const symbols = [...this.desired].filter((s) => !this.refused.has(s));
      if (symbols.length) this.sendAction('subscribe', symbols);
      this.heartbeat = setInterval(() => {
        try {
          ws.send(JSON.stringify({ action: 'heartbeat' }));
        } catch {
          /* close follows */
        }
      }, HEARTBEAT_MS);
      this.heartbeat.unref?.();
      this.log.info({ symbols: symbols.length }, 'twelve data price stream open');
      if (wasReconnect) this.events.onReconnected();
    };
    ws.onmessage = (raw) => this.onMessage(raw);
    ws.onclose = () => {
      this.ws = null;
      this.clearTimers();
      const affected = [...this.streaming];
      this.streaming.clear();
      if (this.stopped) return;
      if (!opened) {
        this.markUnsupported(this.apiKeyLooksDemo() ? 'The demo key cannot open the price stream' : 'The price stream refused this key');
        return;
      }
      this.state = 'reconnecting';
      for (const s of affected) this.events.onSymbolState(s);
      const delay = this.backoffMs + Math.random() * 1000;
      this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
      this.reconnectTimer.unref?.();
    };
  }

  private apiKeyLooksDemo(): boolean {
    return this.apiKey.trim() === '' || this.apiKey.trim() === 'demo';
  }

  private markUnsupported(reason: string): void {
    this.state = 'unsupported';
    this.retrying = false;
    this.lastReason = reason;
    // The demo key fails the handshake every time; retrying would only flap the status.
    this.retryUnsupportedAt = this.apiKeyLooksDemo() ? Number.POSITIVE_INFINITY : this.now() + UNSUPPORTED_RETRY_MS;
    this.log.warn({ reason }, 'twelve data price stream unavailable; polling REST');
    for (const s of this.desired) this.events.onSymbolState(s);
  }

  private onMessage(raw: string): void {
    let msg: { event?: unknown; symbol?: unknown; price?: unknown; timestamp?: unknown; status?: unknown; success?: unknown; fails?: unknown; message?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.event === 'subscribe-status') {
      for (const s of symbolsOf(msg.success)) {
        this.streaming.add(s);
        this.refused.delete(s);
        this.events.onSymbolState(s);
      }
      for (const s of symbolsOf(msg.fails)) {
        this.refused.set(s, typeof msg.message === 'string' ? msg.message.slice(0, 160) : 'The price stream refused this symbol for this key');
        this.streaming.delete(s);
        this.events.onSymbolState(s);
      }
      return;
    }
    if (msg.event !== 'price' || typeof msg.symbol !== 'string' || typeof msg.timestamp !== 'number') return;
    // Prefer the price's exact text from the frame over its binary double.
    const exact = /"price"\s*:\s*"?(-?[0-9]+(?:\.[0-9]+)?)"?/.exec(raw)?.[1];
    const price = normalizeDecimal(exact ?? msg.price);
    if (!price || price.startsWith('-')) return;
    this.events.onPrice(msg.symbol, price, msg.timestamp * 1000);
  }
}

function symbolsOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as { symbol?: unknown }).symbol === 'string' ? (x as { symbol: string }).symbol : null))
    .filter((s): s is string => s !== null);
}
