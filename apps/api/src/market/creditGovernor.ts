import { isoSeconds } from './intervals.ts';

/**
 * Who is asking for credits:
 * - interactive: a person is waiting (first history load, older history);
 * - live: keeping watched series current (polls, reconciliation, backfill);
 * - background: nice to have (quotes, symbol search, availability probes, provider usage, verification).
 *
 * Each priority may use the shared minute and day windows only up to the limit minus its reserve:
 * - minute: background keeps 25% back (at least one credit more than interactive); interactive keeps one credit back
 *   (plans of 4 or more a minute) so a burst of first loads cannot stall the live chart; live keeps nothing back,
 *   since the day pacer already spreads it to about one credit every TRACE_POLL_SECONDS.
 * - day: background keeps 10% back and live 2% (for people); interactive keeps nothing back, but its own spend has a
 *   daily ceiling (INTERACTIVE_DAY_SHARE of the plan), so first loads can never take the credits live polls need.
 */
export type CreditPriority = 'interactive' | 'live' | 'background';

export interface CreditCounters {
  perMinute: { limit: number; used: number; remaining: number; resetsAt: string };
  /** limit null: the plan has no daily cap (TRACE_TD_CREDITS_PER_DAY=0). */
  perDay: { limit: number | null; used: number; remaining: number | null; resetsAt: string };
  /**
   * Set after the provider answered 429: nothing is sent until this instant (the next UTC minute, or the next UTC
   * midnight when the provider said the key's credits for the day are used up).
   */
  blockedUntil: string | null;
  providerRateLimited: number;
  deniedLocally: number;
  /** From the provider's api-credits-* response headers when it sends them. */
  providerCreditsUsed: number | null;
  providerCreditsLeft: number | null;
}

/**
 * - minute / day: this server's own budget would be exceeded (no request was sent);
 * - rate_limited: the provider answered 429 for the current minute;
 * - provider_day: the provider said this key's credits for the UTC day are used up;
 * - interactive_day: requests on someone's behalf used their daily share (INTERACTIVE_DAY_SHARE); live work goes on.
 */
export type CreditDecision = { ok: true } | { ok: false; retryAtMs: number; reason: 'minute' | 'day' | 'rate_limited' | 'provider_day' | 'interactive_day' };

/**
 * Where the day's spend survives a restart or redeploy (SQLite in production; see creditStore.ts). Implementations
 * must not throw: persistence is best effort and never blocks a request.
 */
export interface CreditStore {
  /** What was recorded for this UTC day (YYYY-MM-DD), or null when nothing is stored. */
  load(utcDay: string): { used: number; blockedUntilMs: number } | null;
  save(utcDay: string, used: number, blockedUntilMs: number): void;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Share of the daily cap the live pacer keeps back for people over a whole day (shrinks as the day runs out). */
const PACE_MARGIN_SHARE = 0.1;
/**
 * Most of the daily cap that interactive requests (first history loads, older history) may spend in one UTC day. The
 * rest stays for live polls and background work, so visitors opening series cannot leave the live chart without
 * credits. Counted in memory: after a restart this share starts again from zero (the day's total is persisted).
 */
export const INTERACTIVE_DAY_SHARE = 0.5;

/** UTC calendar day of an instant, as YYYY-MM-DD. */
export function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Global Twelve Data credit budget for this server (one key). Twelve Data counts credits per calendar minute and,
 * on the free plan, per UTC day; this mirrors both windows so the server stays inside them instead of discovering
 * the limit through 429s. A 429 blocks every request until the next UTC minute, or until the next UTC midnight when
 * the provider says the day's credits are used up. The day's spend is kept in a CreditStore when one is attached, so
 * a restart does not hand out the same credits twice.
 */
export class CreditGovernor {
  private minuteStart: number;
  private usedMinute = 0;
  private dayStart: number;
  private usedDay = 0;
  /** Of usedDay, what interactive requests spent (capped by INTERACTIVE_DAY_SHARE). */
  private usedInteractiveDay = 0;
  private blockedUntilMs = 0;
  /** blockedUntilMs comes from the provider's "credits for the day are used up" answer. */
  private providerDayBlocked = false;
  private rateLimited = 0;
  private denied = 0;
  private providerUsed: number | null = null;
  private providerLeft: number | null = null;
  private store: CreditStore | null = null;

  constructor(
    readonly perMinute: number,
    /** 0 means the plan has no daily cap. */
    readonly perDay: number,
    private readonly now: () => number = Date.now,
  ) {
    const t = now();
    this.minuteStart = Math.floor(t / MINUTE) * MINUTE;
    this.dayStart = Math.floor(t / DAY) * DAY;
  }

  /** Loads today's recorded spend (and a provider-declared daily block) and records every later change there. */
  attachStore(store: CreditStore | null): void {
    this.store = store;
    if (!store) return;
    const t = this.now();
    this.roll(t);
    const saved = store.load(utcDayOf(this.dayStart));
    if (!saved) return;
    this.usedDay = Math.max(this.usedDay, Math.max(0, Math.floor(saved.used)));
    if (saved.blockedUntilMs > t && saved.blockedUntilMs > this.blockedUntilMs) {
      this.blockedUntilMs = saved.blockedUntilMs;
      this.providerDayBlocked = true;
    }
  }

  private persist(): void {
    this.store?.save(utcDayOf(this.dayStart), this.usedDay, this.providerDayBlocked ? this.blockedUntilMs : 0);
  }

  private roll(t: number): void {
    const m = Math.floor(t / MINUTE) * MINUTE;
    if (m !== this.minuteStart) {
      this.minuteStart = m;
      this.usedMinute = 0;
    }
    const d = Math.floor(t / DAY) * DAY;
    if (d !== this.dayStart) {
      this.dayStart = d;
      this.usedDay = 0;
      this.usedInteractiveDay = 0;
    }
    if (this.providerDayBlocked && t >= this.blockedUntilMs) this.providerDayBlocked = false;
  }

  private minuteReserve(p: CreditPriority): number {
    const interactive = this.perMinute >= 4 ? 1 : 0;
    if (p === 'interactive') return interactive;
    if (p === 'live') return 0;
    return Math.max(Math.ceil(this.perMinute * 0.25), interactive + 1);
  }

  private dayReserve(p: CreditPriority): number {
    if (this.perDay === 0 || p === 'interactive') return 0;
    return Math.ceil(this.perDay * (p === 'live' ? 0.02 : 0.1));
  }

  /** The most interactive requests may spend in one UTC day (Infinity without a daily cap). */
  private interactiveDayCeiling(): number {
    return this.perDay === 0 ? Number.POSITIVE_INFINITY : Math.ceil(this.perDay * INTERACTIVE_DAY_SHARE);
  }

  /** Decides without spending. */
  check(cost: number, priority: CreditPriority): CreditDecision {
    const t = this.now();
    this.roll(t);
    if (t < this.blockedUntilMs) return { ok: false, retryAtMs: this.blockedUntilMs, reason: this.providerDayBlocked ? 'provider_day' : 'rate_limited' };
    if (this.usedMinute + cost > this.perMinute - this.minuteReserve(priority)) {
      return { ok: false, retryAtMs: this.minuteStart + MINUTE, reason: 'minute' };
    }
    if (this.perDay > 0 && this.usedDay + cost > this.perDay - this.dayReserve(priority)) {
      return { ok: false, retryAtMs: this.dayStart + DAY, reason: 'day' };
    }
    if (priority === 'interactive' && this.usedInteractiveDay + cost > this.interactiveDayCeiling()) {
      return { ok: false, retryAtMs: this.dayStart + DAY, reason: 'interactive_day' };
    }
    return { ok: true };
  }

  /** Spends credits when the priority's reserve allows it. */
  take(cost: number, priority: CreditPriority): CreditDecision {
    const d = this.check(cost, priority);
    if (!d.ok) {
      this.denied += 1;
      return d;
    }
    this.usedMinute += cost;
    this.usedDay += cost;
    if (priority === 'interactive') this.usedInteractiveDay += cost;
    this.persist();
    return d;
  }

  /** The provider answered 429: wait until the next UTC minute, and treat this minute as spent. */
  noteRateLimited(): number {
    const t = this.now();
    this.roll(t);
    this.rateLimited += 1;
    this.usedMinute = Math.max(this.usedMinute, this.perMinute);
    this.blockedUntilMs = Math.max(this.blockedUntilMs, this.minuteStart + MINUTE);
    return this.blockedUntilMs;
  }

  /**
   * The provider answered 429 saying the key's credits for the UTC day are used up (by this server or anyone else
   * using the key): nothing is sent until the next UTC midnight, and the day counts as fully spent.
   */
  noteDailyExhausted(): number {
    const t = this.now();
    this.roll(t);
    this.rateLimited += 1;
    this.usedMinute = Math.max(this.usedMinute, this.perMinute);
    if (this.perDay > 0) this.usedDay = Math.max(this.usedDay, this.perDay);
    this.blockedUntilMs = Math.max(this.blockedUntilMs, this.dayStart + DAY);
    this.providerDayBlocked = true;
    this.persist();
    return this.blockedUntilMs;
  }

  noteProviderHeaders(used: number | null, left: number | null): void {
    if (used !== null) this.providerUsed = used;
    if (left !== null) this.providerLeft = left;
  }

  /** The provider's own count of today's credits for this key (from /api_usage); the day never counts less. */
  noteProviderDailyUsage(used: number, utcDay: string): void {
    const t = this.now();
    this.roll(t);
    if (utcDay !== utcDayOf(this.dayStart) || !Number.isFinite(used) || used <= this.usedDay) return;
    this.usedDay = Math.floor(used);
    this.persist();
  }

  /** Milliseconds until the current UTC day (and its credit window) ends. */
  msToDayEnd(): number {
    const t = this.now();
    this.roll(t);
    return this.dayStart + DAY - t;
  }

  /**
   * How much recurring live work must be stretched (factor >= 1) so that `demandPerMs` credits per millisecond,
   * sustained until the end of the UTC day, fit what is left of the day's live allowance. The allowance keeps the
   * live reserve plus a margin for people that shrinks as the day runs out. 1 when the plan has no daily cap or the
   * demand fits; Infinity when nothing is left for live work today.
   */
  paceFactor(demandPerMs: number): number {
    const ratio = this.paceRatio(demandPerMs);
    return ratio <= 1 ? 1 : ratio;
  }

  /**
   * The same comparison unclamped: projected demand over the live allowance. Below 1 when the demand fits with room to
   * spare (0 without a daily cap or without demand); Infinity when nothing is left for live work today.
   */
  paceRatio(demandPerMs: number): number {
    if (this.perDay === 0 || !(demandPerMs > 0)) return 0;
    const t = this.now();
    this.roll(t);
    const msLeft = this.dayStart + DAY - t;
    const margin = Math.ceil(this.perDay * PACE_MARGIN_SHARE * (msLeft / DAY));
    const allowance = this.perDay - this.dayReserve('live') - margin - this.usedDay;
    if (allowance <= 0) return Number.POSITIVE_INFINITY;
    return (demandPerMs * msLeft) / allowance;
  }

  counters(): CreditCounters {
    const t = this.now();
    this.roll(t);
    return {
      perMinute: {
        limit: this.perMinute,
        used: this.usedMinute,
        remaining: Math.max(0, this.perMinute - this.usedMinute),
        resetsAt: isoSeconds(this.minuteStart + MINUTE),
      },
      perDay: {
        limit: this.perDay === 0 ? null : this.perDay,
        used: this.usedDay,
        remaining: this.perDay === 0 ? null : Math.max(0, this.perDay - this.usedDay),
        resetsAt: isoSeconds(this.dayStart + DAY),
      },
      blockedUntil: t < this.blockedUntilMs ? isoSeconds(this.blockedUntilMs) : null,
      providerRateLimited: this.rateLimited,
      deniedLocally: this.denied,
      providerCreditsUsed: this.providerUsed,
      providerCreditsLeft: this.providerLeft,
    };
  }
}
