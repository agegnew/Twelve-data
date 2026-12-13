import type { Bar, FeedStatusPayload } from '@trace/contracts';
import { type FormingState, fold, type Observation, seedFromBar, startState, stateToBar, tickObservation } from './aggregator.ts';
import { maxDec, minDec } from './bars.ts';
import type { CreditPriority } from './creditGovernor.ts';
import { addDays, type Bucket, bucketAt, INTERVAL_MS, type IntervalId, isDailyInterval, isoSeconds, phaseOf, safeTimeZone } from './intervals.ts';
import { barStartMs, type DeltaReason, SeriesBuffer } from './seriesBuffer.ts';
import { type TwelveDataClient, UpstreamError } from './tdClient.ts';
import type { TdPriceSocket } from './tdSocket.ts';
import { provisionalIdentity, refineIdentity, rowsToBars } from './twelveDataFeed.ts';

export const WARM_BARS = 1000;
const RECONCILE_DELAY_MS = 15_000;
const FINALIZE_GRACE_MS = 2_000;
const UNAVAILABLE_RETRY_MS = 30 * 60_000;
const STALE_AFTER_MS = 30_000;
/** Cadence of polls and reconciliation for a series kept current although nobody watches it (the default series). */
export const IDLE_SPACING_MS = 10 * 60_000;
/** Reason on a provider row fetched while its interval was open, once that interval has passed. */
export const FETCHED_BEFORE_END = 'PROVIDER_BAR_FETCHED_BEFORE_INTERVAL_END';

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };

export interface Availability {
  state: 'unknown' | 'available' | 'unavailable';
  /** The provider's own words when unavailable. */
  reason: string | null;
  /** No new attempt before this instant (unavailable symbols are never retried hot). */
  retryAtMs: number;
}

export interface LiveDeps {
  td: TwelveDataClient;
  socket: TdPriceSocket | null;
  /** Exchange trades for crypto pairs while the Twelve Data stream is unavailable (tradeBridge.ts). */
  trades?: { isStreaming(symbol: string): boolean } | null;
  log: Log;
  now: () => number;
  pollSeconds: number;
  /**
   * Stretches a recurring live cadence (ms) so the day's projected credit spend fits the budget (see
   * MarketRegistry.pacedMs). Identity when absent.
   */
  pace?: (nominalMs: number) => number;
}

type Mode = 'idle' | 'stream' | 'poll' | 'waiting';

/** One curated (symbol, interval) series: its buffer plus the state needed to keep it current. */
export class LiveSeries {
  readonly buffer: SeriesBuffer;
  readonly intervalMs: number;
  phaseMs = 0;
  forming: FormingState | null = null;
  load: 'pending' | 'loading' | 'ready' | 'failed' = 'pending';
  /** A history load has succeeded at least once (a later load is a reload of an existing chart, not a first load). */
  loadedOnce = false;
  loadPromise: Promise<void> | null = null;
  nextLoadAt = 0;
  lastTouchedAt: number;
  lastDataAt = 0;
  lastReconcileAt = 0;
  nextWorkAt = 0;
  workInFlight = false;
  backfillDue = false;
  historyExhausted = false;
  extendInFlight: Promise<'extended' | 'exhausted' | 'unavailable'> | null = null;
  /** A temporary condition to show instead of the normal status (credit wait, provider hiccup). */
  wait: string | null = null;
  /** Ticks that arrived while history was loading; replayed on top of it so no extreme is lost. */
  pendingTicks: Observation[] = [];
  private backoffMs = 30_000;

  constructor(
    readonly symbol: string,
    readonly interval: IntervalId,
    readonly isDefault: boolean,
    now: number,
  ) {
    this.buffer = new SeriesBuffer(provisionalIdentity(symbol, interval));
    this.intervalMs = INTERVAL_MS[interval];
    this.lastTouchedAt = now;
  }

  get seriesKey(): string {
    return this.buffer.seriesKey;
  }
  get timeZone(): string {
    return safeTimeZone(this.buffer.identity.exchangeTimezone);
  }
  active(): boolean {
    return this.isDefault || this.buffer.subscriberCount() > 0;
  }
  /** Someone is streaming it now (a default series is active without being watched). */
  watched(): boolean {
    return this.buffer.subscriberCount() > 0;
  }
  bucketAt(tMs: number): Bucket {
    return bucketAt(this.interval, tMs, { timeZone: this.timeZone, phaseMs: this.phaseMs });
  }
  nextBackoff(now: number): number {
    const at = now + this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 5 * 60_000);
    return at;
  }
  resetBackoff(): void {
    this.backoffMs = 30_000;
  }
}

/**
 * The single Twelve Data upstream for one curated symbol, shared by all its interval series. Live data comes from
 * the shared price WebSocket when the key allows it, otherwise from REST polling of 1-minute bars every
 * TRACE_POLL_SECONDS. Every series builds provisional bars from that one source (open first, high max, low min,
 * close last; origin stream_aggregate) and replaces each ended bar with the provider's bar from REST (reconciliation)
 * as a new revision. Work happens only while one of its series is watched or is a default series; a default series
 * nobody watches is kept current at a slow cadence (IDLE_SPACING_MS). Every recurring cadence is stretched when the
 * day's projected spend would not fit the Twelve Data credit budget, so the live chart keeps working all day.
 */
export class SymbolFeed {
  readonly series = new Map<IntervalId, LiveSeries>();
  mode: Mode = 'idle';
  /** No poll before this instant (credit wait, rate limit or failure backoff); the cadence itself is computed. */
  private pollHoldUntil = 0;
  private lastPollOkAt: number | null = null;
  private pollInFlight = false;
  private pollBackoffMs = 30_000;
  private symbolWait: string | null = null;

  constructor(
    readonly symbol: string,
    readonly availability: Availability,
    private readonly deps: LiveDeps,
  ) {}

  active(): boolean {
    for (const s of this.series.values()) if (s.active()) return true;
    return false;
  }

  /** Someone streams one of this symbol's series. */
  watched(): boolean {
    for (const s of this.series.values()) if (s.watched()) return true;
    return false;
  }

  private pace(nominalMs: number): number {
    return this.deps.pace ? this.deps.pace(nominalMs) : nominalMs;
  }

  /** Poll cadence before budget pacing: TRACE_POLL_SECONDS while watched, IDLE_SPACING_MS otherwise. */
  private nominalPollMs(): number {
    const base = this.deps.pollSeconds * 1000;
    return this.watched() ? base : Math.max(base, IDLE_SPACING_MS);
  }

  /** Minimum gap between reconciliation fetches of one series, before budget pacing. */
  private nominalReconcileMs(series: LiveSeries): number {
    const base = Math.max(series.intervalMs, this.deps.pollSeconds * 1000);
    return series.watched() ? base : Math.max(base, IDLE_SPACING_MS);
  }

  /** Credits per millisecond this symbol's recurring work asks for at its nominal cadences (polls, reconciliation). */
  liveDemandPerMs(): number {
    if (this.mode === 'idle') return 0;
    let demand = this.mode === 'poll' ? 1 / this.nominalPollMs() : 0;
    for (const s of this.series.values()) {
      if (!s.active() || s.load !== 'ready' || (this.mode === 'poll' && s.interval === '1min')) continue;
      demand += 1 / this.nominalReconcileMs(s);
    }
    return demand;
  }

  private pollDue(now: number): boolean {
    if (now < this.pollHoldUntil) return false;
    return this.lastPollOkAt === null || now >= this.lastPollOkAt + this.pace(this.nominalPollMs());
  }

  attach(interval: IntervalId, isDefault: boolean): LiveSeries {
    const existing = this.series.get(interval);
    if (existing) return existing;
    const s = new LiveSeries(this.symbol, interval, isDefault, this.deps.now());
    this.series.set(interval, s);
    return s;
  }

  detach(interval: IntervalId): void {
    const s = this.series.get(interval);
    if (!s) return;
    s.buffer.setSubscriberHook(null);
    this.series.delete(interval);
  }

  /** The registry tells us a series gained or lost watchers. */
  onWatchersChanged(series: LiveSeries): void {
    const now = this.deps.now();
    series.lastTouchedAt = now;
    if (series.active() && series.load === 'ready' && now - series.lastDataAt > STALE_AFTER_MS) series.backfillDue = true;
    if (!this.active()) this.lastPollOkAt = null;
    this.updateMode();
    // The poll cadence (and so the status text) depends on whether anyone watches, not only on the mode.
    for (const s of this.series.values()) this.refreshStatus(s);
  }

  // ------------------------------------------------------------------ history
  /** First history load (single flight). Failures are recorded on the series; this never throws. */
  loadHistory(series: LiveSeries, priority: CreditPriority): Promise<void> {
    if (series.loadPromise) return series.loadPromise;
    const now = this.deps.now();
    if (this.availability.state === 'unavailable' && now < this.availability.retryAtMs) {
      series.load = 'failed';
      this.refreshStatus(series);
      return Promise.resolve();
    }
    series.load = 'loading';
    this.refreshStatus(series);
    const run = async () => {
      const fetchedAt = this.deps.now();
      try {
        const { meta, rows } = await this.deps.td.timeSeries(this.symbol, series.interval, { outputsize: WARM_BARS }, priority);
        if (meta) refineIdentity(series.buffer.identity, meta);
        const bars = rowsToBars(rows, series.interval, series.timeZone, this.deps.now());
        this.markAvailable();
        const last = bars[bars.length - 1];
        if (last && !isDailyInterval(series.interval)) series.phaseMs = phaseOf(barStartMs(last), series.intervalMs);
        series.forming = null;
        series.buffer.replaceAll(bars);
        series.load = 'ready';
        series.loadedOnce = true;
        series.lastDataAt = fetchedAt;
        series.wait = bars.length ? null : 'Twelve Data returned no history for this interval';
        series.resetBackoff();
        if (last) series.buffer.setStatus({ lastObservationAt: isoSeconds(Math.min(fetchedAt, Date.parse(last.endAt ?? '') || fetchedAt)) });
        const replay = series.pendingTicks;
        series.pendingTicks = [];
        const now = this.deps.now();
        const upserts = replay.flatMap((obs) => this.observe(series, obs, obs.tMs, (b) => obs.tMs - b.startMs <= 2000, now, false));
        if (upserts.length) series.buffer.upsert(upserts, 'live');
      } catch (err) {
        series.load = 'failed';
        series.pendingTicks = [];
        series.nextLoadAt = this.recordFailure(series, err);
      } finally {
        series.loadPromise = null;
        this.refreshStatus(series);
      }
    };
    series.loadPromise = run();
    return series.loadPromise;
  }

  /** Older provider history below the oldest retained bar, for deep scrolling (up to the buffer's 5,000-bar cap). */
  extendHistory(series: LiveSeries): Promise<'extended' | 'exhausted' | 'unavailable'> {
    if (series.extendInFlight) return series.extendInFlight;
    const run = async (): Promise<'extended' | 'exhausted' | 'unavailable'> => {
      const first = series.buffer.first();
      const room = series.buffer.maxBars - series.buffer.size();
      if (series.historyExhausted || !first || room <= 0) return 'exhausted';
      const endDate = first.time.kind === 'session_date' ? addDays(first.time.date, -1) : tdDateTime(barStartMs(first) - 1000);
      const want = Math.min(WARM_BARS, room);
      try {
        const { rows } = await this.deps.td.timeSeries(this.symbol, series.interval, { outputsize: want, endDate }, 'interactive');
        const added = series.buffer.prependOlder(rowsToBars(rows, series.interval, series.timeZone, this.deps.now()));
        if (added === 0 || rows.length < want) series.historyExhausted = true;
        return added > 0 ? 'extended' : 'exhausted';
      } catch (err) {
        if (err instanceof UpstreamError && err.permanent) series.historyExhausted = true;
        return 'unavailable';
      }
    };
    series.extendInFlight = run().finally(() => {
      series.extendInFlight = null;
    });
    return series.extendInFlight;
  }

  // ------------------------------------------------------------------ live input
  /**
   * `exactTime`: the source reports trade time to the millisecond (the exchange trade bridge), so it is passed on as
   * the frame's `sourceTime` for the latency meter. Whole-second provider timestamps are not, since they would
   * overstate latency by up to a second.
   */
  onTick(price: string, tMs: number, exactTime = false): void {
    const now = this.deps.now();
    const obs = tickObservation(price, tMs);
    for (const series of this.series.values()) {
      if (series.load === 'loading') {
        if (series.pendingTicks.length < 5000) series.pendingTicks.push(obs);
        continue;
      }
      if (series.load !== 'ready') continue;
      const upserts = this.observe(series, obs, tMs, (b) => tMs - b.startMs <= 2000, now, false);
      if (upserts.length) series.buffer.upsert(upserts, 'live', exactTime ? tMs : undefined);
      series.lastDataAt = now;
      series.buffer.setStatus({ lastObservationAt: isoSeconds(Math.floor(tMs / 1000) * 1000) });
    }
  }

  /**
   * Folds one observation into the series' bucket. Extremes are never dropped: a late observation for a closed bucket
   * widens the stored provisional bar, and a bar the provider already reconciled is left alone.
   */
  private observe(series: LiveSeries, obs: Observation, bucketTimeMs: number, coversStart: (b: Bucket) => boolean, now: number, lateMovesClose: boolean): Bar[] {
    const b = series.bucketAt(bucketTimeMs);
    const f = series.forming;
    if (f && b.id === f.bucket.id) {
      fold(f, obs);
      if (b.endMs <= now) {
        series.forming = null;
        return [stateToBar(f, 'interval_ended')];
      }
      return [stateToBar(f, 'forming')];
    }
    if (b.endMs <= now || (f && b.startMs < f.bucket.startMs)) {
      const existing = series.buffer.barById(b.id);
      if (existing && existing.quality.reconciliation === 'provider_reconciled') return [];
      const st = existing ? fold(seedFromBar(b, existing), obs, lateMovesClose) : startState(b, obs, coversStart(b));
      return [stateToBar(st, 'interval_ended')];
    }
    const out: Bar[] = [];
    if (f) out.push(stateToBar(f, 'interval_ended'));
    const existing = series.buffer.barById(b.id);
    if (existing && existing.quality.reconciliation === 'provider_reconciled') {
      series.forming = null;
      return out;
    }
    series.forming = existing ? fold(seedFromBar(b, existing), obs) : startState(b, obs, coversStart(b));
    out.push(stateToBar(series.forming, 'forming'));
    return out;
  }

  /**
   * Applies provider bars (poll, reconciliation, backfill). Ended rows replace provisional aggregates. A forming row
   * for the bucket being aggregated is merged: the provider knows the open; extremes combine; the newer close wins.
   */
  private ingestProviderBars(series: LiveSeries, bars: Bar[], reason: DeltaReason, fetchedAt: number): void {
    const out: Bar[] = [];
    for (const bar of bars) {
      const f = series.forming;
      if (f && bar.id === f.bucket.id) {
        if (bar.quality.reconciliation === 'provider_reconciled') {
          series.forming = null;
          out.push(bar);
          continue;
        }
        f.open = bar.open;
        f.high = maxDec(f.high, bar.high);
        f.low = minDec(f.low, bar.low);
        if (f.lastObsMs < fetchedAt) {
          f.close = bar.close;
          f.lastObsMs = fetchedAt;
        }
        f.partial = false;
        out.push(stateToBar(f, 'forming'));
        continue;
      }
      out.push(bar);
    }
    if (out.length) series.buffer.upsert(out, reason);
    series.lastDataAt = Math.max(series.lastDataAt, fetchedAt);
  }

  // ------------------------------------------------------------------ maintenance (called about once a second)
  maintain(): void {
    this.updateMode();
    const now = this.deps.now();
    for (const series of this.series.values()) {
      if (series.load === 'failed' && series.active() && now >= series.nextLoadAt && !(this.availability.state === 'unavailable' && now < this.availability.retryAtMs)) {
        // Keeping a chart loaded (the default series, or one that had history before: a reload after a long gap or a
        // backfill reload) is live work, so its retry is never refused by people's daily share. A visitor's first load
        // of another series stays interactive: its retry must not take the minute's last credit from live polls, and
        // it counts toward people's daily share like the first attempt.
        void this.loadHistory(series, series.isDefault || series.loadedOnce ? 'live' : 'interactive');
        continue;
      }
      if (series.load !== 'ready') continue;
      this.finalizeIfEnded(series, now);
      this.endFetchedFormingBars(series, now);
      if (!series.active() || series.workInFlight || now < series.nextWorkAt) continue;
      if (series.backfillDue) {
        if (this.mode === 'poll' && series.interval === '1min' && this.lastPollOkAt !== null) {
          // The next poll fetches every 1-minute bar since the last one; a separate backfill would pay twice.
          series.backfillDue = false;
        } else {
          void this.backfill(series);
          continue;
        }
      }
      if (this.mode === 'poll' && series.interval === '1min') continue; // polling already delivers reconciled 1-minute bars
      const pending = oldestPendingEnded(series, now);
      if (pending && now >= Date.parse(pending.endAt ?? '') + RECONCILE_DELAY_MS && now >= series.lastReconcileAt + this.pace(this.nominalReconcileMs(series))) {
        void this.reconcile(series, barStartMs(pending));
      }
    }
    if (this.mode === 'poll' && !this.pollInFlight && this.pollDue(now)) void this.poll();
    // The poll cadence follows watchers and the day's budget; statuses only emit when the text actually changes.
    if (this.mode === 'poll') for (const s of this.series.values()) this.refreshStatus(s);
  }

  private finalizeIfEnded(series: LiveSeries, now: number): void {
    const f = series.forming;
    if (!f || now < f.bucket.endMs + FINALIZE_GRACE_MS) return;
    series.forming = null;
    series.buffer.upsert([stateToBar(f, 'interval_ended')], 'live');
  }

  /**
   * A provider row fetched while its interval was open says 'forming' until a later fetch replaces it. Once the
   * interval has passed (an unwatched series may not be fetched again for a while) it is labelled ended, with a reason
   * saying its values were fetched before the end; it stays pending until the provider's final bar replaces it.
   */
  private endFetchedFormingBars(series: LiveSeries, now: number): void {
    const bars = series.buffer.current();
    const ended: Bar[] = [];
    for (let i = bars.length - 1, n = 0; i >= 0 && n < 5; i--, n++) {
      const b = bars[i]!;
      if (b.quality.reconciliation === 'provider_reconciled') break;
      if (b.quality.phase !== 'forming' || b.origin !== 'provider_history' || b.endAt === null) continue;
      if (series.forming?.bucket.id === b.id || now < Date.parse(b.endAt) + FINALIZE_GRACE_MS) continue;
      ended.push({ ...b, quality: { phase: 'interval_ended', observedCoverage: b.quality.observedCoverage, reconciliation: 'pending', reasons: [FETCHED_BEFORE_END] } });
    }
    if (ended.length) series.buffer.upsert(ended.reverse(), 'live');
  }

  private updateMode(): void {
    const socket = this.deps.socket;
    const tdStreams = socket?.isStreaming(this.symbol) === true;
    const next: Mode =
      !this.active() || this.availability.state === 'unavailable'
        ? 'idle'
        : tdStreams || this.deps.trades?.isStreaming(this.symbol)
          ? 'stream'
          : !socket || socket.mustPoll(this.symbol)
            ? 'poll'
            : 'waiting';
    if (next === this.mode) return;
    const prev = this.mode;
    this.mode = next;
    if (next === 'poll') {
      // The poll cadence continues from the last successful poll: coming back from a stream retry or from waiting
      // never polls early (lastPollOkAt is null only before the first poll of an activation, which is then due).
      // Polled 1-minute rows are the provider's own bars; nothing is aggregated for that interval.
      const base = this.series.get('1min');
      if (base) base.forming = null;
    }
    if (next === 'stream' && prev !== 'stream') {
      for (const s of this.series.values()) if (s.active() && s.load === 'ready' && this.deps.now() - s.lastDataAt > STALE_AFTER_MS) s.backfillDue = true;
    }
    for (const s of this.series.values()) this.refreshStatus(s);
  }

  /** The price stream reconnected after a drop: refill the gap from REST. */
  onStreamReconnected(): void {
    for (const s of this.series.values()) if (s.load === 'ready') s.backfillDue = true;
  }

  private async poll(): Promise<void> {
    this.pollInFlight = true;
    const t0 = this.deps.now();
    const minutes = this.lastPollOkAt === null ? 3 : Math.ceil((t0 - this.lastPollOkAt) / 60_000) + 2;
    if (minutes > WARM_BARS) {
      try {
        await this.reloadAfterLongGap(t0);
      } finally {
        this.pollInFlight = false;
        for (const s of this.series.values()) this.refreshStatus(s);
      }
      return;
    }
    try {
      const { rows } = await this.deps.td.timeSeries(this.symbol, '1min', { outputsize: Math.max(3, minutes) }, 'live');
      const now = this.deps.now();
      const base = rowsToBars(rows, '1min', 'UTC', now);
      this.markAvailable();
      this.symbolWait = null;
      this.lastPollOkAt = t0;
      this.pollHoldUntil = 0;
      this.pollBackoffMs = 30_000;
      const lastBase = base[base.length - 1];
      const observedTo = lastBase ? Math.min(t0, Date.parse(lastBase.endAt ?? '') || t0) : null;
      for (const series of this.series.values()) {
        if (series.load !== 'ready') continue;
        if (series.interval === '1min') {
          this.ingestProviderBars(series, base, 'live', t0);
        } else if (series.backfillDue) {
          // A backfill still has to fetch everything since this series' last bar. Bars built now would become its
          // last bar, so the backfill would start after them and leave a silent hole; it brings these minutes too.
          continue;
        } else {
          const upserts: Bar[] = [];
          for (const bar of base) {
            const startMs = barStartMs(bar);
            const obs: Observation = { tMs: Math.min(t0, startMs + 60_000), open: bar.open, high: bar.high, low: bar.low, close: bar.close };
            upserts.push(...this.observe(series, obs, startMs, (b) => b.startMs === startMs, now, true));
          }
          if (upserts.length) series.buffer.upsert(upserts, 'live');
          series.lastDataAt = t0;
        }
        if (observedTo !== null) series.buffer.setStatus({ lastObservationAt: isoSeconds(observedTo) });
      }
    } catch (err) {
      const now = this.deps.now();
      if (err instanceof UpstreamError && (err.kind === 'budget' || err.kind === 'rate_limited') && err.retryAtMs) {
        this.symbolWait = err.message;
        this.pollHoldUntil = err.retryAtMs;
      } else if (err instanceof UpstreamError && err.permanent) {
        this.markUnavailable(err.message);
      } else {
        this.symbolWait = `Twelve Data unavailable: ${(err as Error).message}`.slice(0, 200);
        this.pollHoldUntil = now + this.pollBackoffMs;
        this.pollBackoffMs = Math.min(this.pollBackoffMs * 2, 5 * 60_000);
      }
    } finally {
      this.pollInFlight = false;
      for (const s of this.series.values()) this.refreshStatus(s);
    }
  }

  /**
   * The last successful poll is more than WARM_BARS minutes ago (a day-budget hold, a long pause): one capped poll
   * would append the newest bars after a silent hole of several hours. Instead the 1-minute history is reloaded (one
   * revision replacing all bars, live priority) and every other interval is marked for backfill, which fetches its
   * provider bars from its own last bar (or reloads it too when that gap is also too long). Polling then continues
   * from t0. Failures are recorded on the series (a failed load is retried by maintain()).
   */
  private async reloadAfterLongGap(t0: number): Promise<void> {
    for (const s of this.series.values()) if (s.load === 'ready' && s.interval !== '1min') s.backfillDue = true;
    const base = this.series.get('1min');
    if (base && base.load === 'ready') {
      await this.loadHistory(base, 'live');
      if (base.load === 'ready') {
        this.symbolWait = null;
        this.pollHoldUntil = 0;
        this.pollBackoffMs = 30_000;
      }
    }
    this.lastPollOkAt = t0;
  }

  private async reconcile(series: LiveSeries, fromStartMs: number): Promise<void> {
    await this.providerFetch(series, fromStartMs, 'reconciliation');
    series.lastReconcileAt = this.deps.now();
  }

  private async backfill(series: LiveSeries): Promise<void> {
    series.backfillDue = false;
    const last = series.buffer.last();
    if (!last) return;
    const gapBars = Math.ceil((this.deps.now() - barStartMs(last)) / series.intervalMs) + 2;
    if (gapBars > WARM_BARS) {
      await this.loadHistory(series, 'live');
      return;
    }
    await this.providerFetch(series, barStartMs(last), 'backfill');
  }

  /** Fetches provider bars from `fromStartMs` to now and applies them as one revision. */
  private async providerFetch(series: LiveSeries, fromStartMs: number, reason: 'reconciliation' | 'backfill'): Promise<void> {
    series.workInFlight = true;
    const t0 = this.deps.now();
    const count = Math.max(3, Math.min(WARM_BARS, Math.ceil((t0 - fromStartMs) / series.intervalMs) + 2));
    try {
      const { rows } = await this.deps.td.timeSeries(this.symbol, series.interval, { outputsize: count }, 'live');
      this.markAvailable();
      this.ingestProviderBars(series, rowsToBars(rows, series.interval, series.timeZone, this.deps.now()), reason, t0);
      series.wait = null;
      series.resetBackoff();
    } catch (err) {
      if (reason === 'backfill') series.backfillDue = true;
      series.nextWorkAt = this.recordFailure(series, err);
    } finally {
      series.workInFlight = false;
      this.refreshStatus(series);
    }
  }

  /** Records an upstream failure on the series and returns when to try again (never immediately). */
  private recordFailure(series: LiveSeries, err: unknown): number {
    const now = this.deps.now();
    if (err instanceof UpstreamError) {
      if (err.permanent) {
        this.markUnavailable(err.message);
        this.deps.log.warn({ symbol: this.symbol, interval: series.interval, code: err.providerCode }, 'twelve data refused series');
        return this.availability.retryAtMs;
      }
      if ((err.kind === 'budget' || err.kind === 'rate_limited') && err.retryAtMs) {
        series.wait = err.message;
        return err.retryAtMs;
      }
      series.wait = `Twelve Data unavailable: ${err.message}`.slice(0, 200);
    } else {
      series.wait = 'Twelve Data request failed';
      this.deps.log.warn({ symbol: this.symbol, interval: series.interval, err: (err as Error)?.message }, 'twelve data request failed');
    }
    return series.nextBackoff(now);
  }

  private markAvailable(): void {
    this.availability.state = 'available';
    this.availability.reason = null;
    this.availability.retryAtMs = 0;
  }

  private markUnavailable(reason: string): void {
    this.availability.state = 'unavailable';
    this.availability.reason = reason.slice(0, 200);
    this.availability.retryAtMs = this.deps.now() + UNAVAILABLE_RETRY_MS;
    this.updateMode();
    for (const s of this.series.values()) this.refreshStatus(s);
  }

  refreshStatus(series: LiveSeries): void {
    series.buffer.setStatus({ ...this.statusFor(series), source: 'twelve_data' });
  }

  private tradesFeedThis(): boolean {
    const socket = this.deps.socket;
    return socket?.isStreaming(this.symbol) !== true && this.deps.trades?.isStreaming(this.symbol) === true;
  }

  private statusFor(series: LiveSeries): Pick<FeedStatusPayload, 'transport' | 'detail'> {
    if (this.availability.state === 'unavailable') {
      return { transport: 'degraded', detail: `Not available with this Twelve Data key: ${this.availability.reason ?? 'refused'}`.slice(0, 240) };
    }
    if (series.load !== 'ready') {
      return series.wait ? { transport: 'degraded', detail: series.wait } : { transport: 'connecting', detail: 'Loading history from Twelve Data' };
    }
    const wait = series.wait ?? this.symbolWait;
    if (wait) return { transport: 'degraded', detail: wait };
    const built = series.interval === '1min' ? '' : this.mode === 'poll' ? ' · bars built from 1-minute data, reconciled from REST' : ' · bars built from ticks, reconciled from REST';
    switch (this.mode) {
      case 'stream':
        return { transport: 'live', detail: this.tradesFeedThis() ? `Live trades (Binance) · bars reconciled from Twelve Data` : `Twelve Data price stream${built}` };
      case 'poll': {
        const paused = this.pollPausedUntil();
        if (paused !== null) return { transport: 'degraded', detail: `Polling paused to stay within today's Twelve Data credit budget; resumes by ${isoSeconds(paused)}` };
        const why = this.deps.socket?.refusalReason(this.symbol);
        return { transport: 'live', detail: `${this.pollCadenceText()}${why ? ` (${why})` : ''}${built}`.slice(0, 240) };
      }
      case 'waiting':
        return { transport: this.deps.socket?.state === 'reconnecting' ? 'reconnecting' : 'connecting', detail: 'Connecting to the Twelve Data price stream' };
      default:
        // Nothing fetches this series until someone watches it again: say so instead of claiming to connect.
        return { transport: 'closed', detail: 'Not watched, so not updated: Twelve Data updates resume when someone opens this series' };
    }
  }

  /** Next UTC midnight when the budget pacer leaves nothing for live polling today; null otherwise. */
  private pollPausedUntil(): number | null {
    if (Number.isFinite(this.pace(this.nominalPollMs()))) return null;
    return Math.floor(this.deps.now() / 86_400_000) * 86_400_000 + 86_400_000;
  }

  /** The poll cadence as it is now, and why it differs from TRACE_POLL_SECONDS. */
  private pollCadenceText(): string {
    const base = this.deps.pollSeconds * 1000;
    const nominal = this.nominalPollMs();
    const actual = this.pace(nominal);
    const text = `Polling Twelve Data every ${spacingText(actual)}`;
    if (actual > nominal) return `${text}, slowed to fit today's Twelve Data credit budget`;
    if (nominal > base) return `${text} while nobody watches (every ${spacingText(base)} when watched)`;
    return text;
  }
}

/** Oldest ended bar at the tail that the provider has not reconciled yet (bounded scan). */
function oldestPendingEnded(series: LiveSeries, now: number): Bar | null {
  const bars = series.buffer.current();
  let found: Bar | null = null;
  for (let i = bars.length - 1, n = 0; i >= 0 && n < 200; i--, n++) {
    const b = bars[i]!;
    if (b.quality.reconciliation === 'provider_reconciled') break;
    const ended = b.quality.phase === 'interval_ended' || (b.endAt !== null && Date.parse(b.endAt) <= now);
    if (ended) found = b;
  }
  return found;
}

/** "120 s", "10 min" (whole minutes from 10 min up), "3 h" (whole hours). */
function spacingText(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms >= 600_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${Math.round(ms / 1000)} s`;
}

/** Twelve Data end_date for intraday requests made with timezone=UTC. */
function tdDateTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}
