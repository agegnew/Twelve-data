// Real-time ticks for crypto pairs when the Twelve Data price stream is not available (for example on the demo key).
// Public Binance trades (the venue Twelve Data reports for BTC/USD) feed the same aggregation path as the Twelve Data
// stream; every bar is still reconciled from Twelve Data REST, so the provider's bars win. Opt-in: TRACE_CRYPTO_TRADES.
import { normalizeDecimal } from './bars.ts';
import type { PriceSocketEvents, SocketFactory, SocketLike } from './tdSocket.ts';

const URL_BASE = 'wss://data-stream.binance.vision/stream?streams=';
const FLUSH_MS = 100;
const STALL_MS = 30_000;
const CRYPTO = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'LTC', 'AVAX', 'DOT', 'LINK', 'TRX', 'MATIC', 'SHIB']);

/** BTC/USD → btcusdt; null for anything that is not a listed crypto pair quoted in USD. */
export function binanceStreamName(symbol: string): string | null {
  const m = /^([A-Z0-9]{2,10})\/USD$/.exec(symbol);
  return m && CRYPTO.has(m[1]!) ? `${m[1]!.toLowerCase()}usdt` : null;
}

type Window = { lo: string; loT: number; hi: string; hiT: number; last: string; lastT: number };
type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

export class TradeBridge {
  private ws: SocketLike | null = null;
  private key = '';
  private bySymbol = new Map<string, string>(); // stream name → symbol
  private streaming = new Set<string>();
  private windows = new Map<string, Window>();
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMessageAt = 0;
  private backoffMs = 1_000;
  private stopped = false;

  constructor(
    private readonly factory: SocketFactory | null,
    private readonly events: Pick<PriceSocketEvents, 'onPrice' | 'onSymbolState'>,
    private readonly log: Log,
    private readonly now: () => number = Date.now,
  ) {}

  isStreaming(symbol: string): boolean {
    return this.streaming.has(symbol);
  }

  /** Symbols that should receive exchange trades now (the caller passes only those Twelve Data cannot stream). */
  setDesired(symbols: Iterable<string>): void {
    if (this.stopped || !this.factory) return;
    const next = new Map<string, string>();
    for (const s of symbols) {
      const name = binanceStreamName(s);
      if (name) next.set(name, s);
    }
    const key = [...next.keys()].sort().join('/');
    if (key === this.key) return;
    this.key = key;
    this.bySymbol = next;
    this.close();
    if (key) this.open();
  }

  stop(): void {
    this.stopped = true;
    this.close();
  }

  private open(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const key = this.key;
    const ws = this.factory!(URL_BASE + key.split('/').map((n) => `${n}@trade`).join('/'));
    this.ws = ws;
    this.lastMessageAt = this.now();
    ws.onopen = () => {
      this.backoffMs = 1_000;
      this.log.info({ streams: key }, 'exchange trades: connected');
    };
    ws.onmessage = (data) => this.onMessage(data);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.flushTimer) clearInterval(this.flushTimer);
      this.flushTimer = null;
      this.dropStreaming();
      if (!this.stopped && this.key) {
        this.retryTimer = setTimeout(() => this.open(), this.backoffMs);
        this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      }
    };
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
  }

  private close(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.windows.clear();
    this.dropStreaming();
  }

  private dropStreaming(): void {
    const was = [...this.streaming];
    this.streaming.clear();
    for (const s of was) this.events.onSymbolState(s);
  }

  private onMessage(data: string): void {
    this.lastMessageAt = this.now();
    let msg: { stream?: string; data?: { p?: string; T?: number } };
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const symbol = msg.stream ? this.bySymbol.get(msg.stream.split('@')[0]!) : undefined;
    // Exchange prices come padded to 8 decimals ("47741.89000000"); trailing zeros carry no information.
    const price = msg.data?.p !== undefined ? normalizeDecimal(String(msg.data.p).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')) : null;
    const t = Number(msg.data?.T);
    if (!symbol || !price || !Number.isFinite(t)) return;
    const w = this.windows.get(symbol);
    if (!w) this.windows.set(symbol, { lo: price, loT: t, hi: price, hiT: t, last: price, lastT: t });
    else {
      if (Number(price) < Number(w.lo)) Object.assign(w, { lo: price, loT: t });
      if (Number(price) > Number(w.hi)) Object.assign(w, { hi: price, hiT: t });
      if (t >= w.lastT) Object.assign(w, { last: price, lastT: t });
    }
    if (!this.streaming.has(symbol)) {
      this.streaming.add(symbol);
      this.events.onSymbolState(symbol);
    }
  }

  /** Every 100 ms: the window's low, high and last trade, in time order, so extremes are never lost. */
  private flush(): void {
    if (this.ws && this.now() - this.lastMessageAt > STALL_MS) {
      this.log.warn({}, 'exchange trades: stalled, reconnecting');
      const ws = this.ws;
      ws.onclose?.();
      ws.close();
      return;
    }
    for (const [symbol, w] of this.windows) {
      const ticks: Array<[string, number]> = [[w.lo, w.loT], [w.hi, w.hiT], [w.last, w.lastT]];
      ticks.sort((a, b) => a[1] - b[1]);
      for (const [p, t] of ticks) this.events.onPrice(symbol, p, t);
    }
    this.windows.clear();
  }
}
