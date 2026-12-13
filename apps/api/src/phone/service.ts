// Phone calls: Trace phones the person when a price alert triggers or a reminder is due, even with the tab closed.
//
// - The number, the armed alerts, the reminders and a log of calls live in SQLite (migration 4), per session.
// - Price alerts are watched here, on the server's own live series: the service subscribes to the series buffer
//   (which keeps that feed running) and compares each new close with the level, using exact decimals. The side is
//   decided from the server's latest close when the alert is armed, never from what a browser claims.
// - Reminders are timers. On start, armed alerts are watched again and pending reminders rescheduled; a reminder
//   whose time passed while the server was down is called if it is at most 10 minutes late, otherwise marked missed.
// - Caps protect the Twilio minutes: calls per session per hour, calls per day overall, alerts and reminders per
//   session, a 24 h life for alerts and reminders, and a hard one-minute limit on every call (twilio.ts).
import Decimal from 'decimal.js';
import type { Db } from '../db.ts';
import { ApiError } from '../errors.ts';
import { newId } from '../ids.ts';
import type { MarketRegistry } from '../market/registry.ts';
import { last4, maskPhone, normalizePhone } from './numbers.ts';
import { alertSpeech, reminderSpeech, speakable, TEST_SPEECH } from './speech.ts';
import type { CallScripts } from './callScript.ts';
import { type CallOutcome, placeCall, sayTwiml, type TwilioAccount } from './twilio.ts';

export const PHONE_LIMITS = {
  alertsPerSession: 5,
  alertsTotal: 50,
  remindersPerSession: 5,
  maxReminderMinutes: 24 * 60,
  alertLifeMs: 24 * 3_600_000,
  callsPerSessionPerHour: 6,
  lateReminderGraceMs: 10 * 60_000,
} as const;

export interface PhoneAlertView {
  id: string;
  seriesKey: string;
  symbol: string;
  price: string;
  side: 'above' | 'below';
  label: string;
  createdAt: string;
  expiresAt: string;
}
export interface PhoneReminderView {
  id: string;
  text: string;
  dueAt: string;
}
export interface PhoneCallView {
  id: string;
  kind: 'alert' | 'reminder' | 'test';
  summary: string;
  status: 'placed' | 'failed';
  error: string | null;
  createdAt: string;
}
export interface PhoneStatus {
  /** Twilio is configured on this server. */
  enabled: boolean;
  /** Masked ("+971 ••• 3456"); the full number is never sent back. */
  number: string | null;
  last4: string | null;
  alerts: PhoneAlertView[];
  reminders: PhoneReminderView[];
  calls: PhoneCallView[];
  callsLeftToday: number;
}

type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
type AlertRow = { id: string; owner_session_id: string; series_key: string; symbol: string; price: string; side: 'above' | 'below'; label: string; created_at: string; expires_at: string };
type ReminderRow = { id: string; owner_session_id: string; text: string; due_at: string };

const PRICE = /^\d{1,15}(?:\.\d{1,12})?$/;

export interface PhoneDeps {
  fetch?: typeof fetch;
  now?: () => number;
  /** Scripts served from a link (Trace's voice, a call that listens). Without it the script travels inline. */
  scripts?: CallScripts;
}

export class PhoneService {
  readonly enabled: boolean;
  private readonly account: TwilioAccount;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private readonly scripts: CallScripts | null;
  private readonly callsPerDay: number;
  /** seriesKey → unsubscribe, while at least one armed alert watches that series. */
  private readonly watches = new Map<string, () => void>();
  /** Alerts being called right now (a fast feed can report the crossing twice before the database says "fired"). */
  private readonly firing = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Db,
    private readonly market: MarketRegistry,
    config: { accountSid: string; authToken: string; from: string; callsPerDay: number },
    private readonly log: Log,
    deps: PhoneDeps = {},
  ) {
    this.account = { accountSid: config.accountSid, authToken: config.authToken, from: config.from };
    this.callsPerDay = config.callsPerDay;
    this.enabled = config.accountSid !== '' && config.authToken !== '' && normalizePhone(config.from) !== null && config.callsPerDay > 0;
    this.doFetch = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.scripts = deps.scripts ?? null;
  }

  // ------------------------------------------------------------------------------------------------ lifecycle

  /** Watches armed alerts again and reschedules pending reminders (after a restart). */
  start(): void {
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare("UPDATE phone_alerts SET status = 'expired' WHERE status = 'armed' AND expires_at <= ?").run(nowIso);
    const keys = this.db.prepare("SELECT DISTINCT series_key AS k FROM phone_alerts WHERE status = 'armed'").all() as Array<{ k: string }>;
    for (const { k } of keys) this.watch(k);
    const pending = this.db.prepare("SELECT id, owner_session_id, text, due_at FROM phone_reminders WHERE status = 'pending'").all() as ReminderRow[];
    for (const r of pending) this.schedule(r);
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  stop(): void {
    for (const off of this.watches.values()) off();
    this.watches.clear();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  // ------------------------------------------------------------------------------------------------ number

  status(owner: string): PhoneStatus {
    const num = this.numberOf(owner);
    const alerts = (this.db.prepare("SELECT * FROM phone_alerts WHERE owner_session_id = ? AND status = 'armed' ORDER BY created_at").all(owner) as AlertRow[]).map((r) => ({
      id: r.id,
      seriesKey: r.series_key,
      symbol: r.symbol,
      price: r.price,
      side: r.side,
      label: r.label,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
    const reminders = (this.db.prepare("SELECT id, text, due_at FROM phone_reminders WHERE owner_session_id = ? AND status = 'pending' ORDER BY due_at").all(owner) as ReminderRow[]).map((r) => ({
      id: r.id,
      text: r.text,
      dueAt: r.due_at,
    }));
    const calls = (
      this.db.prepare('SELECT id, kind, summary, status, error, created_at FROM phone_calls WHERE owner_session_id = ? ORDER BY created_at DESC LIMIT 5').all(owner) as Array<{
        id: string;
        kind: PhoneCallView['kind'];
        summary: string;
        status: PhoneCallView['status'];
        error: string | null;
        created_at: string;
      }>
    ).map((c) => ({ id: c.id, kind: c.kind, summary: c.summary, status: c.status, error: c.error, createdAt: c.created_at }));
    return {
      enabled: this.enabled,
      number: num ? maskPhone(num) : null,
      last4: num ? last4(num) : null,
      alerts,
      reminders,
      calls,
      callsLeftToday: this.enabled ? Math.max(0, this.callsPerDay - this.callsSince(null, this.now() - 86_400_000)) : 0,
    };
  }

  setNumber(owner: string, raw: string): void {
    this.requireEnabled();
    const e164 = normalizePhone(raw);
    if (!e164) throw new ApiError('INVALID_REQUEST', 'Use the international form with the country code, like +971 50 123 4567.');
    this.db
      .prepare('INSERT INTO phone_numbers(owner_session_id, e164, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner_session_id) DO UPDATE SET e164 = excluded.e164, updated_at = excluded.updated_at')
      .run(owner, e164, new Date(this.now()).toISOString());
  }

  /** Forgets the number; armed alerts and reminders are cancelled with it (they would have nowhere to ring). */
  clearNumber(owner: string): void {
    this.db.prepare('DELETE FROM phone_numbers WHERE owner_session_id = ?').run(owner);
    this.db.prepare("UPDATE phone_alerts SET status = 'cancelled' WHERE owner_session_id = ? AND status = 'armed'").run(owner);
    const rs = this.db.prepare("SELECT id FROM phone_reminders WHERE owner_session_id = ? AND status = 'pending'").all(owner) as Array<{ id: string }>;
    for (const r of rs) this.unschedule(r.id);
    this.db.prepare("UPDATE phone_reminders SET status = 'cancelled' WHERE owner_session_id = ? AND status = 'pending'").run(owner);
    this.rewatch();
  }

  // ------------------------------------------------------------------------------------------------ alerts

  /** Arms "phone me when the live price crosses this level" on a series this server serves. */
  async armAlert(owner: string, input: { seriesKey: string; price: string; label: string }): Promise<PhoneAlertView> {
    this.requireEnabled();
    this.requireNumber(owner);
    if (!PRICE.test(input.price) || new Decimal(input.price).lte(0)) throw new ApiError('INVALID_REQUEST', 'The alert price must be a positive decimal.');
    const spec = this.market.spec(input.seriesKey);
    if (!spec || !this.market.isCapturable(input.seriesKey)) throw new ApiError('INVALID_REQUEST', 'Phone alerts work on the market series this server serves.');
    const price = new Decimal(input.price).toString();
    const mine = this.db.prepare("SELECT id, series_key, price FROM phone_alerts WHERE owner_session_id = ? AND status = 'armed'").all(owner) as Array<{ id: string; series_key: string; price: string }>;
    const same = mine.find((a) => a.series_key === input.seriesKey && new Decimal(a.price).eq(price));
    if (same) return this.alertView(same.id)!;
    if (mine.length >= PHONE_LIMITS.alertsPerSession) throw new ApiError('UNSUPPORTED_OPERATION', `At most ${PHONE_LIMITS.alertsPerSession} phone alerts at a time. Remove one first.`);
    const total = (this.db.prepare("SELECT COUNT(*) AS n FROM phone_alerts WHERE status = 'armed'").get() as { n: number }).n;
    if (total >= PHONE_LIMITS.alertsTotal) throw new ApiError('RATE_LIMITED', 'This server is watching as many phone alerts as it can. Try again later.', { retryable: false });
    const buffer = await this.market.ensure(input.seriesKey);
    const close = buffer?.last()?.close;
    if (!close) throw new ApiError('UPSTREAM_UNAVAILABLE', 'There is no live price for this series yet, so the alert cannot be set.', { retryable: true });
    const side: 'above' | 'below' = new Decimal(close).gte(price) ? 'above' : 'below';
    const id = newId('pal');
    const created = this.now();
    this.db
      .prepare("INSERT INTO phone_alerts(id, owner_session_id, series_key, symbol, price, side, label, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'armed', ?, ?)")
      .run(id, owner, input.seriesKey, spec.symbol, price, side, speakable(input.label, 40) || 'Alert', new Date(created).toISOString(), new Date(created + PHONE_LIMITS.alertLifeMs).toISOString());
    this.watch(input.seriesKey);
    this.log.info({ alertId: id, seriesKey: input.seriesKey }, 'phone: alert armed');
    return this.alertView(id)!;
  }

  cancelAlert(owner: string, id: string): boolean {
    const r = this.db.prepare("UPDATE phone_alerts SET status = 'cancelled' WHERE id = ? AND owner_session_id = ? AND status = 'armed'").run(id, owner);
    if (r.changes) this.rewatch();
    return r.changes > 0;
  }

  /** Cancels this session's armed alerts on one series at one level (the chart's bell turned off). */
  cancelAlertAt(owner: string, seriesKey: string, price: string): number {
    if (!PRICE.test(price)) return 0;
    const rows = this.db.prepare("SELECT id, price FROM phone_alerts WHERE owner_session_id = ? AND series_key = ? AND status = 'armed'").all(owner, seriesKey) as Array<{ id: string; price: string }>;
    let n = 0;
    for (const r of rows) if (new Decimal(r.price).eq(price) && this.cancelAlert(owner, r.id)) n++;
    return n;
  }

  private alertView(id: string): PhoneAlertView | null {
    const r = this.db.prepare('SELECT * FROM phone_alerts WHERE id = ?').get(id) as AlertRow | undefined;
    return r ? { id: r.id, seriesKey: r.series_key, symbol: r.symbol, price: r.price, side: r.side, label: r.label, createdAt: r.created_at, expiresAt: r.expires_at } : null;
  }

  /** Subscribes once per series; every new close is checked against that series' armed alerts. */
  private watch(seriesKey: string): void {
    if (this.watches.has(seriesKey)) return;
    const buffer = this.market.open(seriesKey);
    if (!buffer) {
      this.db.prepare("UPDATE phone_alerts SET status = 'expired' WHERE series_key = ? AND status = 'armed'").run(seriesKey);
      return;
    }
    const off = buffer.subscribe((e) => {
      if (e.type !== 'delta') return;
      const close = buffer.last()?.close;
      if (close) this.check(seriesKey, close);
    });
    this.watches.set(seriesKey, off);
  }

  /** Drops subscriptions no armed alert needs any more (so the feed can idle again). */
  private rewatch(): void {
    const needed = new Set((this.db.prepare("SELECT DISTINCT series_key AS k FROM phone_alerts WHERE status = 'armed'").all() as Array<{ k: string }>).map((r) => r.k));
    for (const [k, off] of this.watches) {
      if (needed.has(k)) continue;
      off();
      this.watches.delete(k);
    }
  }

  private check(seriesKey: string, close: string): void {
    const rows = this.db.prepare("SELECT * FROM phone_alerts WHERE series_key = ? AND status = 'armed'").all(seriesKey) as AlertRow[];
    const c = new Decimal(close);
    let fired = false;
    for (const a of rows) {
      if (this.firing.has(a.id)) continue;
      const crossed = a.side === 'below' ? c.gte(a.price) : c.lte(a.price);
      if (!crossed) continue;
      this.firing.add(a.id);
      fired = true;
      this.db.prepare("UPDATE phone_alerts SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'armed'").run(new Date(this.now()).toISOString(), a.id);
      const speech = alertSpeech({ symbol: a.symbol, price: a.price, label: a.label, direction: a.side === 'below' ? 'up' : 'down', last: c.toString() });
      void this.call(a.owner_session_id, 'alert', `${a.symbol} ${a.side === 'below' ? 'rose above' : 'fell below'} ${a.price}`, speech, a.series_key)
        .catch((err: unknown) => this.log.warn({ err: String(err) }, 'phone: alert call failed'))
        .finally(() => this.firing.delete(a.id));
    }
    if (fired) this.rewatch();
  }

  // ------------------------------------------------------------------------------------------------ reminders

  addReminder(owner: string, input: { minutes: number; text: string }): PhoneReminderView {
    this.requireEnabled();
    this.requireNumber(owner);
    const minutes = Math.round(input.minutes);
    if (!(minutes >= 1 && minutes <= PHONE_LIMITS.maxReminderMinutes)) throw new ApiError('INVALID_REQUEST', 'A reminder can be 1 minute to 24 hours away.');
    const pending = (this.db.prepare("SELECT COUNT(*) AS n FROM phone_reminders WHERE owner_session_id = ? AND status = 'pending'").get(owner) as { n: number }).n;
    if (pending >= PHONE_LIMITS.remindersPerSession) throw new ApiError('UNSUPPORTED_OPERATION', `At most ${PHONE_LIMITS.remindersPerSession} reminders at a time. Remove one first.`);
    const text = speakable(input.text) || 'Check the chart.';
    const row: ReminderRow = { id: newId('prm'), owner_session_id: owner, text, due_at: new Date(this.now() + minutes * 60_000).toISOString() };
    this.db.prepare("INSERT INTO phone_reminders(id, owner_session_id, text, due_at, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)").run(row.id, owner, text, row.due_at, new Date(this.now()).toISOString());
    this.schedule(row);
    return { id: row.id, text: row.text, dueAt: row.due_at };
  }

  cancelReminder(owner: string, id: string): boolean {
    const r = this.db.prepare("UPDATE phone_reminders SET status = 'cancelled' WHERE id = ? AND owner_session_id = ? AND status = 'pending'").run(id, owner);
    if (r.changes) this.unschedule(id);
    return r.changes > 0;
  }

  private schedule(r: ReminderRow): void {
    const wait = Date.parse(r.due_at) - this.now();
    if (wait < -PHONE_LIMITS.lateReminderGraceMs) {
      this.db.prepare("UPDATE phone_reminders SET status = 'missed' WHERE id = ? AND status = 'pending'").run(r.id);
      return;
    }
    const t = setTimeout(() => this.fireReminder(r.id), Math.max(0, wait));
    t.unref?.();
    this.timers.set(r.id, t);
  }

  private unschedule(id: string): void {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
  }

  /** Public for tests (fake clocks); normally a timer calls it. */
  fireReminder(id: string): Promise<void> {
    this.timers.delete(id);
    const r = this.db.prepare("SELECT id, owner_session_id, text, due_at FROM phone_reminders WHERE id = ? AND status = 'pending'").get(id) as ReminderRow | undefined;
    if (!r) return Promise.resolve();
    this.db.prepare("UPDATE phone_reminders SET status = 'called' WHERE id = ?").run(id);
    return this.call(r.owner_session_id, 'reminder', `Reminder: ${r.text}`, reminderSpeech(r.text))
      .then(() => undefined)
      .catch((err: unknown) => this.log.warn({ err: String(err) }, 'phone: reminder call failed'));
  }

  // ------------------------------------------------------------------------------------------------ calls

  /** A short call that proves the setup works. Counts against the same caps. */
  async testCall(owner: string): Promise<PhoneCallView> {
    this.requireEnabled();
    this.requireNumber(owner);
    const out = await this.call(owner, 'test', 'Test call', TEST_SPEECH);
    if (out.status === 'failed') throw new ApiError('UPSTREAM_UNAVAILABLE', out.error ?? 'The call could not be placed.', { retryable: false });
    return out;
  }

  /** Places one call (or records why not). Never throws for an upstream refusal: the log row says what happened. */
  private async call(owner: string, kind: PhoneCallView['kind'], summary: string, speech: readonly string[], seriesKey: string | null = null): Promise<PhoneCallView> {
    const to = this.numberOf(owner);
    const at = this.now();
    let outcome: CallOutcome;
    if (!this.enabled) outcome = { ok: false, code: null, message: 'Phone calls are not set up on this server.' };
    else if (!to) outcome = { ok: false, code: null, message: 'No phone number is saved.' };
    else if (this.callsSince(owner, at - 3_600_000) >= PHONE_LIMITS.callsPerSessionPerHour) outcome = { ok: false, code: null, message: `At most ${PHONE_LIMITS.callsPerSessionPerHour} calls per hour.` };
    else if (this.callsSince(null, at - 86_400_000) >= this.callsPerDay) outcome = { ok: false, code: null, message: 'This server used its phone calls for today.' };
    else outcome = await placeCall(this.account, to, this.scripts ? { url: await this.scripts.open(owner, seriesKey, speech) } : sayTwiml(speech), this.doFetch);
    const view: PhoneCallView = {
      id: newId('pcl'),
      kind,
      summary: summary.slice(0, 120),
      status: outcome.ok ? 'placed' : 'failed',
      error: outcome.ok ? null : outcome.message.slice(0, 300),
      createdAt: new Date(at).toISOString(),
    };
    this.db
      .prepare('INSERT INTO phone_calls(id, owner_session_id, kind, summary, status, provider_sid, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(view.id, owner, kind, view.summary, view.status, outcome.ok ? outcome.sid : null, view.error, view.createdAt);
    if (outcome.ok) this.log.info({ kind, callId: view.id }, 'phone: call placed');
    else this.log.warn({ kind, code: outcome.code, reason: outcome.message }, 'phone: call not placed');
    return view;
  }

  /** Calls attempted since `sinceMs` by one session (or by everyone when owner is null). Failed attempts count too. */
  private callsSince(owner: string | null, sinceMs: number): number {
    const since = new Date(sinceMs).toISOString();
    const row = owner
      ? this.db.prepare('SELECT COUNT(*) AS n FROM phone_calls WHERE owner_session_id = ? AND created_at >= ?').get(owner, since)
      : this.db.prepare("SELECT COUNT(*) AS n FROM phone_calls WHERE created_at >= ? AND status = 'placed'").get(since);
    return (row as { n: number }).n;
  }

  // ------------------------------------------------------------------------------------------------ helpers

  private numberOf(owner: string): string | null {
    const r = this.db.prepare('SELECT e164 FROM phone_numbers WHERE owner_session_id = ?').get(owner) as { e164: string } | undefined;
    return r?.e164 ?? null;
  }

  private requireEnabled(): void {
    if (!this.enabled) throw new ApiError('FEATURE_NOT_ENABLED', 'Phone calls are not set up on this server (Twilio credentials are missing).');
  }

  private requireNumber(owner: string): void {
    if (!this.numberOf(owner)) throw new ApiError('UNSUPPORTED_OPERATION', 'Save a phone number first.');
  }

  /** Expires old alerts every minute. */
  private sweep(): void {
    const r = this.db.prepare("UPDATE phone_alerts SET status = 'expired' WHERE status = 'armed' AND expires_at <= ?").run(new Date(this.now()).toISOString());
    if (r.changes) this.rewatch();
  }
}
