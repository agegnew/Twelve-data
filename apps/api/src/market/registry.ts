import type { InstrumentsResponse, SeriesIdentity } from '@trace/contracts';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { curatedHint, FIXTURE_NAME, isStressSeriesKey, STRESS_IDENTITY, STRESS_NAME } from './catalog.ts';
import { type CreditCounters, CreditGovernor, type CreditPriority, type CreditStore } from './creditGovernor.ts';
import { openCreditStore, SqliteCreditStore } from './creditStore.ts';
import { type InfoHost, MarketInfoService } from './info.ts';
import type { IntervalId } from './intervals.ts';
import { type Availability, type LiveSeries, SymbolFeed } from './liveSeries.ts';
import { SeriesBuffer } from './seriesBuffer.ts';
import { StressFeed } from './stressFeed.ts';
import { SYNTHETIC_IDENTITY, SyntheticFeed } from './syntheticFeed.ts';
import { type FetchLike, TwelveDataClient } from './tdClient.ts';
import { defaultSocketFactory, type SocketFactory, TdPriceSocket } from './tdSocket.ts';
import { TradeBridge } from './tradeBridge.ts';
import { provisionalIdentity, twelveDataSeriesKey } from './twelveDataFeed.ts';

/*
 * MarketRegistry: owns every server-side series buffer and the single upstream per symbol.
 *
 * Series this server can serve (nothing else is ever created or fetched):
 *   fixture  DEMO/USD 1min, synthetic, always on when TRACE_FEED_MODE includes fixture.
 *   stress   DEMO-STRESS/USD 1min, synthetic, ~TRACE_STRESS_TICKS_PER_SEC ticks/s only while a stream client watches;
 *            never capturable (snapshots, agents).
 *   live     Twelve Data, curated TRACE_LIVE_SYMBOLS x TRACE_INTERVALS only, created lazily on first request. The
 *            default series (first symbol at TRACE_LIVE_INTERVAL) loads at start and is never evicted.
 *
 * Stable API for other modules:
 *   buffers                  loaded buffers by seriesKey (read-only for callers)
 *   get(key)                 loaded buffer or undefined; never creates, never calls upstream
 *   knows(key)               any series this server can serve, loaded or not
 *   spec(key)                { kind, symbol, interval, isDefault } for a servable key
 *   open(key)                sync: loaded or lazily created buffer (history loads in the background)
 *   needsFirstLoad(key)      open(key) would now start a first history load (a credit spent on someone's behalf)
 *   ensure(key)              async: open + wait for the first history load attempt
 *   ensureSeries(sym, int)   async: the same by curated (symbol, interval); throws ApiError 422 otherwise
 *   seriesKeyFor(sym, int)   servable series key for a symbol and interval, or undefined
 *   defaultSeriesKey()       the series a new session should open
 *   isCapturable(key)        false for the stress series
 *   availabilityOf(key)      { state: available | unavailable | unknown, reason } (provider's own reason)
 *   extendHistory(key) / canExtendHistory(key)   older provider history for GET /api/v1/series paging
 *   touch(key)               marks a series as requested (idle eviction after 10 min without watchers or requests)
 *   instruments(q?)          curated list for GET /api/v1/instruments (with availability, see InstrumentItem)
 *   credits()                credit governor counters (no upstream call); today's spend survives restarts (SQLite)
 *   td                       governed Twelve Data REST client (null when live is off); use td.get(path, params, priority)
 *   info                     quote / symbol search / usage service
 *   identities(), ready(), start(), stop()
 */

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

export type SeriesKind = 'fixture' | 'stress' | 'live';
export interface SeriesSpec {
  kind: SeriesKind;
  seriesKey: string;
  symbol: string;
  interval: string;
  isDefault: boolean;
}

type ContractInstrument = InstrumentsResponse['items'][number];

/** GET /api/v1/instruments item: the contract's fields plus availability and honest source labels. */
export interface InstrumentItem extends ContractInstrument {
  kind: SeriesKind;
  availability: Availability['state'];
  /** The provider's reason when unavailable (e.g. the demo key refusing ETH/USD). */
  reason: string | null;
  /** Always true here: every listed instrument is streamed by Trace. */
  streamed: true;
  defaultSeriesKey: string;
  /** 'Twelve Data', 'Synthetic' or 'Synthetic · stress test'. */
  sourceLabel: string;
}

export interface MarketRegistryOptions {
  fetch?: FetchLike;
  /** undefined: the runtime WebSocket; null: no price stream (always poll REST). */
  socketFactory?: SocketFactory | null;
  now?: () => number;
  idleMs?: number;
  maintenanceMs?: number;
  /** Probe unknown curated symbols in the background with spare credits (default true). */
  probe?: boolean;
  /**
   * Where the credit governor keeps today's spend. undefined: `db` when given, else its own connection to
   * config.databasePath (nothing for ':memory:'); null: memory only.
   */
  creditStore?: CreditStore | null;
  /** The application's migrated database connection, used for the credit record when given. */
  db?: Db;
}

const DEFAULT_IDLE_MS = 10 * 60_000;
const EVICTION_SWEEP_MS = 30_000;
const PROBE_GAP_MS = 5_000;
/** Paced cadences are whole multiples of this. */
const PACE_STEP_MS = 10_000;
/** A faster paced cadence is adopted only once the current one has held this long... */
const PACE_HOLD_MS = 10 * 60_000;
/** ...and the need is this share below the next faster step. */
const PACE_HYSTERESIS = 0.03;

export class MarketRegistry {
  readonly buffers = new Map<string, SeriesBuffer>();
  readonly governor: CreditGovernor;
  readonly td: TwelveDataClient | null;
  readonly info: MarketInfoService;
  private readonly socket: TdPriceSocket | null;
  private readonly trades: TradeBridge | null;
  private readonly specs = new Map<string, SeriesSpec>();
  private readonly feeds = new Map<string, SymbolFeed>();
  private readonly availability = new Map<string, Availability>();
  private readonly defaultKeys = new Set<string>();
  /** Paced cadence in use per nominal cadence (see pacedMs): since when, last asked for, and on which UTC day. */
  private readonly paced = new Map<number, { ms: number; since: number; seenAt: number; day: number }>();
  private fixtureFeed: SyntheticFeed | null = null;
  private stress: { buffer: SeriesBuffer; feed: StressFeed } | null = null;
  private stressTouchedAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private lastSweepAt = 0;
  private lastProbeAt = 0;
  private probeInFlight = false;
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly maintenanceMs: number;
  private readonly probeEnabled: boolean;
  private closeCreditStore: (() => void) | null = null;

  constructor(
    private readonly config: Config,
    private readonly log: Log,
    opts: MarketRegistryOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.maintenanceMs = opts.maintenanceMs ?? 1000;
    this.probeEnabled = opts.probe ?? true;
    this.governor = new CreditGovernor(config.tdCreditsPerMinute, config.tdCreditsPerDay, this.now);
    const live = config.feedSources.has('live');
    const fixture = config.feedSources.has('fixture');
    this.td = live ? new TwelveDataClient(config.twelveDataApiKey, this.governor, opts.fetch ? { fetch: opts.fetch } : {}) : null;
    this.socket = live
      ? new TdPriceSocket(
          config.twelveDataApiKey,
          opts.socketFactory === undefined ? defaultSocketFactory() : opts.socketFactory,
          {
            onPrice: (symbol, price, tMs) => this.feeds.get(symbol)?.onTick(price, tMs),
            onSymbolState: (symbol) =>
              queueMicrotask(() => {
                this.syncTrades();
                this.feeds.get(symbol)?.maintain();
              }),
            onReconnected: () => {
              for (const f of this.feeds.values()) f.onStreamReconnected();
            },
          },
          log,
          this.now,
        )
      : null;
    this.trades =
      live && config.cryptoTrades
        ? new TradeBridge(defaultSocketFactory(), {
            onPrice: (symbol, price, tMs) => this.feeds.get(symbol)?.onTick(price, tMs, true),
            onSymbolState: (symbol) => queueMicrotask(() => this.feeds.get(symbol)?.maintain()),
          }, log, this.now)
        : null;
    if (live) this.attachCreditStore(opts);

    if (fixture) {
      this.specs.set(SYNTHETIC_IDENTITY.seriesKey, { kind: 'fixture', seriesKey: SYNTHETIC_IDENTITY.seriesKey, symbol: SYNTHETIC_IDENTITY.symbol, interval: '1min', isDefault: true });
      this.defaultKeys.add(SYNTHETIC_IDENTITY.seriesKey);
      if (config.stressTicksPerSec > 0) {
        this.specs.set(STRESS_IDENTITY.seriesKey, { kind: 'stress', seriesKey: STRESS_IDENTITY.seriesKey, symbol: STRESS_IDENTITY.symbol, interval: '1min', isDefault: false });
      }
    }
    if (live) {
      for (const symbol of config.liveSymbols) {
        this.availability.set(symbol, { state: 'unknown', reason: null, retryAtMs: 0 });
        for (const interval of config.intervals) {
          const isDefault = symbol === config.liveSymbols[0] && interval === config.liveInterval;
          const seriesKey = twelveDataSeriesKey(symbol, interval);
          this.specs.set(seriesKey, { kind: 'live', seriesKey, symbol, interval, isDefault });
          if (isDefault) this.defaultKeys.add(seriesKey);
        }
      }
    }
    this.info = new MarketInfoService(this.infoHost(), this.now);
  }

  async start(): Promise<void> {
    if (this.specs.has(SYNTHETIC_IDENTITY.seriesKey) && !this.fixtureFeed) {
      const buf = new SeriesBuffer({ ...SYNTHETIC_IDENTITY });
      this.buffers.set(buf.seriesKey, buf);
      this.fixtureFeed = new SyntheticFeed(buf, this.config.fixtureTickMs);
      this.fixtureFeed.start();
    }
    this.timer = setInterval(() => this.maintain(), this.maintenanceMs);
    this.timer.unref?.();
    const loads: Array<Promise<unknown>> = [];
    for (const key of this.defaultKeys) if (this.specs.get(key)?.kind === 'live') loads.push(this.ensure(key));
    this.maintain();
    await Promise.all(loads);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.fixtureFeed?.stop();
    this.stress?.feed.stop();
    this.socket?.stop();
    this.trades?.stop();
    const close = this.closeCreditStore;
    this.closeCreditStore = null;
    try {
      close?.();
    } catch {
      /* already closed */
    }
  }

  /** Today's Twelve Data spend is recorded in SQLite, so a restart or redeploy does not spend the same credits twice. */
  private attachCreditStore(opts: MarketRegistryOptions): void {
    if (opts.creditStore !== undefined) {
      this.governor.attachStore(opts.creditStore);
      return;
    }
    if (opts.db) {
      try {
        this.governor.attachStore(new SqliteCreditStore(opts.db, this.log, this.now));
      } catch (err) {
        this.log.warn({ err: (err as Error)?.message }, 'twelve data credit record unavailable; the day budget is kept in memory only');
      }
      return;
    }
    const opened = openCreditStore(this.config.databasePath, this.log, this.now);
    if (!opened) return;
    this.closeCreditStore = opened.close;
    this.governor.attachStore(opened.store);
  }

  // ------------------------------------------------------------------ lookups
  get(seriesKey: string): SeriesBuffer | undefined {
    return this.buffers.get(seriesKey);
  }

  knows(seriesKey: string): boolean {
    return this.specs.has(seriesKey);
  }

  spec(seriesKey: string): SeriesSpec | undefined {
    const s = this.specs.get(seriesKey);
    return s ? { ...s } : undefined;
  }

  seriesKeyFor(symbol: string, interval: string): string | undefined {
    const wanted = symbol.trim().toUpperCase();
    for (const s of this.specs.values()) if (s.interval === interval && s.symbol.toUpperCase() === wanted) return s.seriesKey;
    return undefined;
  }

  defaultSeriesKey(): string | null {
    for (const s of this.specs.values()) if (s.kind === 'live' && s.isDefault) return s.seriesKey;
    return this.specs.has(SYNTHETIC_IDENTITY.seriesKey) ? SYNTHETIC_IDENTITY.seriesKey : null;
  }

  isCapturable(seriesKey: string): boolean {
    return !isStressSeriesKey(seriesKey);
  }

  availabilityOf(seriesKey: string): { state: Availability['state']; reason: string | null } {
    const s = this.specs.get(seriesKey);
    if (!s) return { state: 'unavailable', reason: 'Not a series this server serves.' };
    if (s.kind !== 'live') return { state: 'available', reason: null };
    const a = this.availability.get(s.symbol);
    return { state: a?.state ?? 'unknown', reason: a?.reason ?? null };
  }

  identities(): SeriesIdentity[] {
    return [...this.buffers.values()].map((b) => ({ ...b.identity }));
  }

  /** Default series have data, or have honestly reported that they cannot get any. */
  ready(): boolean {
    for (const key of this.defaultKeys) {
      const b = this.buffers.get(key);
      if (b && b.size() === 0 && b.status.transport !== 'degraded') return false;
    }
    return true;
  }

  credits(): CreditCounters {
    return this.governor.counters();
  }

  /**
   * Whether open(key) would now start a first history load from Twelve Data, i.e. spend a credit on someone's behalf:
   * a curated series not created yet (or never attempted), or a first load that failed and whose retry is due. False
   * while a load is in flight (people opening it then share that one load), once loaded (even with no bars), for a
   * series that had history before (keeping it loaded is the server's own upkeep), and while the provider refuses the
   * symbol (answered from what is known). Use it to charge per-person credit budgets only when a credit is spent.
   */
  needsFirstLoad(seriesKey: string): boolean {
    const s = this.specs.get(seriesKey);
    if (s?.kind !== 'live' || !this.td) return false;
    const now = this.now();
    const a = this.availability.get(s.symbol);
    if (a?.state === 'unavailable' && now < a.retryAtMs) return false;
    const series = this.feeds.get(s.symbol)?.series.get(s.interval as IntervalId);
    if (!series) return true;
    if (series.loadPromise || series.loadedOnce) return false;
    return series.load === 'pending' || (series.load === 'failed' && now >= series.nextLoadAt);
  }

  touch(seriesKey: string): void {
    const s = this.specs.get(seriesKey);
    if (s?.kind === 'live') {
      const series = this.feeds.get(s.symbol)?.series.get(s.interval as IntervalId);
      if (series) series.lastTouchedAt = this.now();
    } else if (s?.kind === 'stress') {
      this.stressTouchedAt = this.now();
    }
  }

  // ------------------------------------------------------------------ lazy creation
  /** Loaded or lazily created buffer for a servable key; history loads in the background. Unknown keys: undefined. */
  open(seriesKey: string): SeriesBuffer | undefined {
    const spec = this.specs.get(seriesKey);
    if (!spec) return undefined;
    if (spec.kind === 'fixture') return this.buffers.get(seriesKey);
    if (spec.kind === 'stress') return this.openStress();
    return this.openLive(spec, 'interactive').buffer;
  }

  async ensure(seriesKey: string): Promise<SeriesBuffer | undefined> {
    const spec = this.specs.get(seriesKey);
    if (!spec) return undefined;
    if (spec.kind !== 'live') return this.open(seriesKey);
    const series = this.openLive(spec, 'interactive');
    if (series.loadPromise) await series.loadPromise;
    return series.buffer;
  }

  async ensureSeries(symbol: string, interval: string): Promise<SeriesBuffer> {
    const key = this.seriesKeyFor(symbol, interval);
    if (!key) {
      throw new ApiError('UNSUPPORTED_OPERATION', `${symbol} at ${interval} is not one of this server's curated series.`, {
        details: [{ field: 'symbol', reason: 'Only curated instruments and intervals are streamed.' }],
      });
    }
    return (await this.ensure(key))!;
  }

  private feedFor(symbol: string): SymbolFeed {
    let feed = this.feeds.get(symbol);
    if (!feed) {
      let a = this.availability.get(symbol);
      if (!a) {
        a = { state: 'unknown', reason: null, retryAtMs: 0 };
        this.availability.set(symbol, a);
      }
      feed = new SymbolFeed(symbol, a, { td: this.td!, socket: this.socket, trades: this.trades, log: this.log, now: this.now, pollSeconds: this.config.pollSeconds, pace: (ms) => this.pacedMs(ms) });
      this.feeds.set(symbol, feed);
    }
    return feed;
  }

  private openLive(spec: SeriesSpec, priority: CreditPriority): LiveSeries {
    const feed = this.feedFor(spec.symbol);
    const interval = spec.interval as IntervalId;
    let series = feed.series.get(interval);
    if (!series) {
      const created = feed.attach(interval, spec.isDefault);
      created.buffer.setSubscriberHook(() => {
        feed.onWatchersChanged(created);
        this.syncSocket();
      });
      this.buffers.set(spec.seriesKey, created.buffer);
      series = created;
    }
    const now = this.now();
    series.lastTouchedAt = now;
    // Reloading a series that had history before keeps an existing chart current: live work, like maintain()'s retry.
    if (series.load === 'pending' || (series.load === 'failed' && now >= series.nextLoadAt)) void feed.loadHistory(series, series.loadedOnce ? 'live' : priority);
    return series;
  }

  private openStress(): SeriesBuffer | undefined {
    if (!this.specs.has(STRESS_IDENTITY.seriesKey)) return undefined;
    this.stressTouchedAt = this.now();
    if (!this.stress) {
      // Few retained revisions: at ~1000 revisions/s they would only cost memory, and stress data is never captured.
      const buffer = new SeriesBuffer({ ...STRESS_IDENTITY }, 5000, 64);
      const feed = new StressFeed(buffer, this.config.stressTicksPerSec, this.now);
      buffer.setSubscriberHook((n) => {
        this.stressTouchedAt = this.now();
        feed.setActive(n > 0);
      });
      this.stress = { buffer, feed };
      this.buffers.set(buffer.seriesKey, buffer);
    }
    if (!this.stress.feed.running) this.stress.feed.prepare();
    return this.stress.buffer;
  }

  // ------------------------------------------------------------------ history paging
  canExtendHistory(seriesKey: string): boolean {
    const s = this.specs.get(seriesKey);
    if (s?.kind !== 'live') return false;
    const series = this.feeds.get(s.symbol)?.series.get(s.interval as IntervalId);
    return !!series && series.load === 'ready' && !series.historyExhausted && series.buffer.size() < series.buffer.maxBars;
  }

  /** Fetches provider history older than the oldest retained bar (interactive credits). */
  async extendHistory(seriesKey: string): Promise<'extended' | 'exhausted' | 'unavailable'> {
    const s = this.specs.get(seriesKey);
    if (s?.kind !== 'live') return 'exhausted';
    const feed = this.feeds.get(s.symbol);
    const series = feed?.series.get(s.interval as IntervalId);
    if (!feed || !series || series.load !== 'ready') return 'unavailable';
    series.lastTouchedAt = this.now();
    return feed.extendHistory(series);
  }

  // ------------------------------------------------------------------ instruments
  instruments(q?: string): InstrumentItem[] {
    const items: InstrumentItem[] = [];
    if (this.td) {
      for (const symbol of this.config.liveSymbols) {
        const options = this.config.intervals.map((interval) => ({ ...(this.buffers.get(twelveDataSeriesKey(symbol, interval))?.identity ?? provisionalIdentity(symbol, interval)) }));
        const ref = options.find((o) => o.venue !== null) ?? options[0]!;
        const a = this.availability.get(symbol);
        items.push({
          symbol,
          name: curatedHint(symbol)?.name ?? symbol,
          venue: ref.venue,
          assetType: ref.assetType,
          currency: ref.currency,
          seriesOptions: options,
          kind: 'live',
          availability: a?.state ?? 'unknown',
          reason: a?.reason ?? null,
          streamed: true,
          defaultSeriesKey: twelveDataSeriesKey(symbol, this.config.liveInterval),
          sourceLabel: 'Twelve Data',
        });
      }
    }
    const synthetic = (identity: SeriesIdentity, name: string, kind: SeriesKind, sourceLabel: string): InstrumentItem => ({
      symbol: identity.symbol,
      name,
      venue: identity.venue,
      assetType: identity.assetType,
      currency: identity.currency,
      seriesOptions: [{ ...identity }],
      kind,
      availability: 'available',
      reason: null,
      streamed: true,
      defaultSeriesKey: identity.seriesKey,
      sourceLabel,
    });
    if (this.specs.has(SYNTHETIC_IDENTITY.seriesKey)) items.push(synthetic(SYNTHETIC_IDENTITY, FIXTURE_NAME, 'fixture', 'Synthetic'));
    if (this.specs.has(STRESS_IDENTITY.seriesKey)) items.push(synthetic(STRESS_IDENTITY, STRESS_NAME, 'stress', 'Synthetic · stress test'));
    if (!q) return items;
    const needle = q.toLowerCase();
    return items.filter((i) => i.symbol.toLowerCase().includes(needle) || i.name.toLowerCase().includes(needle));
  }

  // ------------------------------------------------------------------ upkeep
  /**
   * A recurring live cadence (poll or reconciliation of one series), stretched when every feed's recurring work at
   * its nominal cadence, sustained to the end of the UTC day, would not fit what is left of the day's credit budget.
   * Rounded up to whole 10 s steps; Infinity when nothing is left today.
   *
   * With hysteresis, so the cadence (and the status text that shows it) does not flip between neighbouring steps as
   * each poll and the shrinking margin nudge the factor: a slower cadence, a pause or a resume is adopted at once (the
   * budget needs it), but a faster one only when the need has fallen a whole step plus PACE_HYSTERESIS below the
   * cadence in use and that cadence has held for PACE_HOLD_MS. A new UTC day starts afresh.
   */
  pacedMs(nominalMs: number): number {
    let demand = 0;
    for (const f of this.feeds.values()) demand += f.liveDemandPerMs();
    const ratio = this.governor.paceRatio(demand);
    // The cadence the budget needs (below nominal when there is room to spare), and the step adopted for it.
    const need = nominalMs * ratio;
    const target = ratio <= 1 ? nominalMs : Number.isFinite(ratio) ? Math.ceil(need / PACE_STEP_MS) * PACE_STEP_MS : Number.POSITIVE_INFINITY;
    const t = this.now();
    const day = Math.floor(t / 86_400_000);
    const held = this.paced.get(nominalMs);
    const keep =
      held !== undefined &&
      held.day === day &&
      t - held.seenAt <= PACE_HOLD_MS &&
      Number.isFinite(held.ms) &&
      Number.isFinite(target) &&
      target < held.ms &&
      (need > (held.ms - PACE_STEP_MS) * (1 - PACE_HYSTERESIS) || t - held.since < PACE_HOLD_MS);
    if (keep) {
      held.seenAt = t;
      return held.ms;
    }
    if (held && held.ms === target && held.day === day) held.seenAt = t;
    else this.paced.set(nominalMs, { ms: target, since: t, seenAt: t, day });
    return target;
  }

  private syncSocket(): void {
    if (!this.socket) return;
    const symbols: string[] = [];
    for (const f of this.feeds.values()) if (f.active() && f.availability.state !== 'unavailable') symbols.push(f.symbol);
    this.socket.setDesired(symbols);
    this.syncTrades();
  }

  /** Exchange trades only for active symbols the Twelve Data stream is not carrying. */
  private syncTrades(): void {
    if (!this.trades) return;
    const symbols: string[] = [];
    for (const f of this.feeds.values()) if (f.active() && f.availability.state !== 'unavailable' && !this.socket?.isStreaming(f.symbol)) symbols.push(f.symbol);
    this.trades.setDesired(symbols);
  }

  private maintain(): void {
    const now = this.now();
    this.syncSocket();
    for (const feed of this.feeds.values()) feed.maintain();
    if (now - this.lastSweepAt >= EVICTION_SWEEP_MS) {
      this.lastSweepAt = now;
      this.evictIdle(now);
    }
    this.probe(now);
  }

  /** Drops series nobody watched or requested for idleMs (default series stay). Snapshots hold their own copies. */
  private evictIdle(now: number): void {
    for (const feed of [...this.feeds.values()]) {
      for (const [interval, series] of [...feed.series]) {
        if (series.isDefault || series.buffer.subscriberCount() > 0 || series.loadPromise || series.extendInFlight || series.workInFlight) continue;
        if (now - series.lastTouchedAt < this.idleMs) continue;
        feed.detach(interval);
        this.buffers.delete(series.seriesKey);
      }
      if (feed.series.size === 0) this.feeds.delete(feed.symbol);
    }
    if (this.stress && this.stress.buffer.subscriberCount() === 0 && now - this.stressTouchedAt >= this.idleMs) {
      this.stress.feed.stop();
      this.stress.buffer.setSubscriberHook(null);
      this.buffers.delete(this.stress.buffer.seriesKey);
      this.stress = null;
    }
    this.syncSocket();
  }

  /**
   * Learns which curated symbols this key can load, one at a time and only with spare credits, so the instrument
   * list can grey out refused symbols (with the provider's reason) before anyone clicks them.
   */
  private probe(now: number): void {
    if (!this.td || !this.probeEnabled || this.probeInFlight || now - this.lastProbeAt < PROBE_GAP_MS) return;
    const symbol = this.config.liveSymbols.find((s) => this.availability.get(s)?.state === 'unknown' && ![...(this.feeds.get(s)?.series.values() ?? [])].some((x) => x.load === 'loading'));
    if (!symbol || !this.governor.check(1, 'background').ok) return;
    const spec = this.specs.get(twelveDataSeriesKey(symbol, this.config.liveInterval));
    if (!spec) return;
    this.lastProbeAt = now;
    this.probeInFlight = true;
    const series = this.openLive(spec, 'background');
    void (series.loadPromise ?? Promise.resolve()).finally(() => {
      this.probeInFlight = false;
    });
  }

  private infoHost(): InfoHost {
    return {
      td: this.td,
      defaultSeriesKeyFor: (symbol) => {
        const s = this.config.liveSymbols.find((x) => x.toUpperCase() === symbol.trim().toUpperCase());
        return s && this.td ? twelveDataSeriesKey(s, this.config.liveInterval) : undefined;
      },
      liveSymbolFor: (key) => {
        const s = this.specs.get(key);
        return s?.kind === 'live' ? s.symbol : undefined;
      },
      syntheticBuffer: (key) => {
        const s = this.specs.get(key);
        if (s?.kind === 'fixture') return this.buffers.get(key);
        if (s?.kind === 'stress') return this.openStress();
        return undefined;
      },
      assetTypeFor: (key) => this.buffers.get(key)?.identity.assetType ?? null,
      unavailableReason: (symbol) => {
        const a = this.availability.get(symbol);
        return a?.state === 'unavailable' && this.now() < a.retryAtMs ? (a.reason ?? 'refused') : null;
      },
    };
  }
}
