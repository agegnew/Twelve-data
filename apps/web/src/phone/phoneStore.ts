// Phone calls, browser side: the server's view of this session's number (masked), phone alerts, reminders and last
// calls, plus the requests that change them. The server does the watching and the calling (apps/api/src/phone), so
// a phone alert still rings with this tab closed. This file only mirrors its state and asks it for changes.
import { create } from 'zustand';
import { ApiFailure, apiRequest } from '../api.ts';
import { onAlertTurnedOff } from '../state/alerts.ts';
import { useWorkspace } from '../state/workspace.ts';

export interface PhoneAlert {
  id: string;
  seriesKey: string;
  symbol: string;
  price: string;
  side: 'above' | 'below';
  label: string;
  createdAt: string;
  expiresAt: string;
}
export interface PhoneReminder {
  id: string;
  text: string;
  dueAt: string;
}
export interface PhoneCall {
  id: string;
  kind: 'alert' | 'reminder' | 'test';
  summary: string;
  status: 'placed' | 'failed';
  error: string | null;
  createdAt: string;
}
export interface PhoneState {
  /** The first status answer arrived. */
  loaded: boolean;
  /** Twilio is configured on the server. */
  enabled: boolean;
  /** Masked, e.g. "+971 ••• 3456". */
  number: string | null;
  last4: string | null;
  alerts: PhoneAlert[];
  reminders: PhoneReminder[];
  calls: PhoneCall[];
  callsLeftToday: number;
}

type StatusBody = Omit<PhoneState, 'loaded'> & { requestId: string };

export const usePhone = create<PhoneState>(() => ({ loaded: false, enabled: false, number: null, last4: null, alerts: [], reminders: [], calls: [], callsLeftToday: 0 }));

function apply(b: StatusBody): void {
  usePhone.setState({ loaded: true, enabled: b.enabled, number: b.number, last4: b.last4, alerts: b.alerts, reminders: b.reminders, calls: b.calls, callsLeftToday: b.callsLeftToday });
}

/** A failure in plain words for the screen. */
export function phoneProblem(err: unknown): string {
  if (err instanceof ApiFailure) {
    if (err.status === 0) return 'Trace could not reach the server.';
    if (err.status === 404 && /route not found/i.test(err.message)) return 'This server does not have phone calls yet.';
    return err.message;
  }
  return 'Something went wrong.';
}

export async function refreshPhone(): Promise<void> {
  try {
    apply(await apiRequest<StatusBody>('GET', '/api/v1/phone'));
  } catch {
    // Keep the last known state; the settings section shows its own errors.
  }
}

export async function savePhoneNumber(number: string): Promise<void> {
  apply(await apiRequest<StatusBody>('PUT', '/api/v1/phone/number', { number }));
}

export async function forgetPhoneNumber(): Promise<void> {
  apply(await apiRequest<StatusBody>('DELETE', '/api/v1/phone/number'));
}

export async function armPhoneAlert(seriesKey: string, price: string, label: string): Promise<PhoneAlert> {
  const b = await apiRequest<StatusBody & { alert: PhoneAlert }>('POST', '/api/v1/phone/alerts', { seriesKey, price, label });
  apply(b);
  return b.alert;
}

export async function cancelPhoneAlert(id: string): Promise<void> {
  apply(await apiRequest<StatusBody>('DELETE', `/api/v1/phone/alerts/${encodeURIComponent(id)}`));
}

export async function addPhoneReminder(minutes: number, text: string): Promise<PhoneReminder> {
  const b = await apiRequest<StatusBody & { reminder: PhoneReminder }>('POST', '/api/v1/phone/reminders', { minutes, text });
  apply(b);
  return b.reminder;
}

export async function cancelPhoneReminder(id: string): Promise<void> {
  apply(await apiRequest<StatusBody>('DELETE', `/api/v1/phone/reminders/${encodeURIComponent(id)}`));
}

export async function testPhoneCall(): Promise<PhoneCall> {
  const b = await apiRequest<StatusBody & { call: PhoneCall }>('POST', '/api/v1/phone/test');
  apply(b);
  return b.call;
}

/** A level as an exact decimal string for the server ("100250.5", never "1.0025e5"). */
export function priceText(price: number): string {
  const t = String(price);
  return /e/i.test(t) ? price.toFixed(12).replace(/\.?0+$/, '') : t;
}

/** The armed phone alert on this series at this level, if any. */
export function phoneAlertAt(alerts: readonly PhoneAlert[], seriesKey: string | null, price: number): PhoneAlert | undefined {
  return seriesKey ? alerts.find((a) => a.seriesKey === seriesKey && Number(a.price) === price) : undefined;
}

/** What the AI analyst is told about phone calls (one line of its chart context). */
export function phoneContextLine(): string {
  const p = usePhone.getState();
  if (!p.loaded) return 'Phone calls: unknown right now; do not offer them.';
  if (!p.enabled) return 'Phone calls: not available on this server; do not offer them.';
  if (!p.last4) {
    const tz = typeof Intl === 'undefined' ? '' : Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `Phone calls: available. No phone number saved yet: ask for their mobile number before setting a call.${tz ? ` Their time zone is ${tz}: a local number starting with 0 gets that country's code (for example Asia/Dubai means +971, dropping the 0).` : ''}`;
  }
  const alerts = p.alerts.map((a) => `${a.symbol} at ${a.price}`).join(', ');
  const parts = [`Phone calls: available; calls go to the number ending ${p.last4}.`];
  parts.push(alerts ? `Phone alerts set: ${alerts}.` : 'No phone alerts set.');
  if (p.reminders.length) parts.push(`${p.reminders.length} reminder call${p.reminders.length > 1 ? 's' : ''} pending.`);
  return parts.join(' ');
}

// Load once the session exists, and keep the list fresh while something is armed (a call may have fired).
useWorkspace.subscribe((s, prev) => {
  if (s.boot === 'ready' && prev.boot !== 'ready') void refreshPhone();
});
if (useWorkspace.getState().boot === 'ready') void refreshPhone();
if (typeof window !== 'undefined') {
  setInterval(() => {
    const p = usePhone.getState();
    if ((p.alerts.length || p.reminders.length) && !document.hidden) void refreshPhone();
  }, 30_000);
}

// Turning a chart bell off also cancels the phone alert at that level, so nothing rings that the person removed.
onAlertTurnedOff((seriesKey, price) => {
  const hit = phoneAlertAt(usePhone.getState().alerts, seriesKey, price);
  if (hit) void cancelPhoneAlert(hit.id).catch(() => {});
});
