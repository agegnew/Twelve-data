// "Talk to the chart": applies the workspace actions an answer asked for (switch series, indicators, zoom, alert,
// scan, echoes). The service checked their form; here each is checked against what this workspace offers, and every
// outcome (done or why not) becomes a short line under the answer, so nothing changes silently.
import type { AgentAction } from '@trace/contracts';
import { addIndicator, type IndicatorDraft, removeIndicator, useIndicators } from '../chart/indicatorStore.ts';
import { intervalDef, intervalLabel } from '../format.ts';
import { addPhoneReminder, armPhoneAlert, phoneProblem, savePhoneNumber, usePhone } from '../phone/phoneStore.ts';
import { alertsFor, toggleAlert, useAlerts } from '../state/alerts.ts';
import { getChart, returnToLatest, runRule, selectSeries, seriesIdentity, setDraft, useWorkspace } from '../state/workspace.ts';
import { showEchoes } from './echoes.tsx';
import { exposeForTests } from '../devHooks.ts';

export interface Applied {
  ok: boolean;
  text: string;
  /** A call or reminder waits for a phone number: the answer shows a small number field (Settings stays optional). */
  needsPhone?: boolean;
}

type PhoneAction = Extract<AgentAction, { kind: 'call' } | { kind: 'remind' }>;
/** Calls and reminders asked for before any number was known. They are set up as soon as a number arrives. */
let pendingPhone: Array<{ action: PhoneAction; seriesKey: string; onThisChart: boolean; at: number }> = [];
const PENDING_MS = 15 * 60_000;
const ASK_NUMBER = 'What number should I call? Type it below with the country code, or just tell me. (Settings → Phone calls works too, if you prefer.)';

function keepPending(action: PhoneAction, seriesKey: string, onThisChart: boolean): Applied {
  const now = Date.now();
  const same = (x: PhoneAction) => JSON.stringify(x) === JSON.stringify(action);
  pendingPhone = [...pendingPhone.filter((p) => now - p.at < PENDING_MS && !same(p.action)), { action, seriesKey, onThisChart, at: now }].slice(-3);
  return { ok: false, text: ASK_NUMBER, needsPhone: true };
}

/** Sets up the calls and reminders that were waiting for a number (once a number is saved). */
async function replayPending(): Promise<Applied[]> {
  const now = Date.now();
  const due = pendingPhone.filter((p) => now - p.at < PENDING_MS);
  pendingPhone = [];
  const out: Applied[] = [];
  for (const p of due) out.push(p.action.kind === 'call' ? await callAlert(p.action, p.seriesKey, p.onThisChart) : await remind(p.action));
  return out;
}

/** Country calling codes for the time zones Trace's people are most likely in, for numbers typed with a leading 0. */
const ZONE_CODE: Record<string, string> = {
  'Asia/Dubai': '971', 'Asia/Muscat': '968', 'Asia/Riyadh': '966', 'Asia/Qatar': '974', 'Asia/Bahrain': '973', 'Asia/Kuwait': '965',
  'Africa/Addis_Ababa': '251', 'Africa/Cairo': '20', 'Africa/Nairobi': '254', 'Asia/Kolkata': '91', 'Asia/Karachi': '92',
  'Europe/London': '44', 'Europe/Paris': '33', 'Europe/Berlin': '49', 'Europe/Madrid': '34', 'Europe/Rome': '39', 'Europe/Amsterdam': '31',
};

/** "+971 50 123 4567", "00971…", or a local "050 123 4567" (country code from the time zone) → "+97150…"; null if unreadable. */
export function phoneFromInput(raw: string): string | null {
  let t = raw.trim().replace(/[\s().-]/g, '');
  if (t.startsWith('00')) t = `+${t.slice(2)}`;
  if (/^0\d{6,12}$/.test(t)) {
    const zone = typeof Intl === 'undefined' ? '' : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const cc = ZONE_CODE[zone];
    if (!cc) return null;
    t = `+${cc}${t.slice(1)}`;
  }
  if (/^\d{8,15}$/.test(t)) t = `+${t}`;
  return /^\+[1-9]\d{7,14}$/.test(t) ? t : null;
}

/** The number field under an answer: saves the number, then sets up what was waiting for it. Throws a plain message. */
export async function completePhone(raw: string): Promise<Applied[]> {
  const number = phoneFromInput(raw);
  if (!number) throw new Error('Type the number with its country code, like +971 50 123 4567.');
  try {
    await savePhoneNumber(number);
  } catch (err) {
    throw new Error(phoneProblem(err));
  }
  return [{ ok: true, text: `Saved your number (${usePhone.getState().number ?? 'for calls'})` }, ...(await replayPending())];
}

const NAMES: Record<string, string> = { sma: 'SMA', ema: 'EMA', bbands: 'Bollinger Bands', rsi: 'RSI', volume: 'Volume' };
const DEFAULT_PERIOD: Record<string, number> = { sma: 20, ema: 20, bbands: 20, rsi: 14 };

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The loaded series for a symbol and interval (either may be null: keep the current one). */
export function findSeries(symbol: string | null, interval: string | null): { seriesKey: string; label: string } | { reason: string } {
  const ws = useWorkspace.getState();
  const cur = seriesIdentity();
  const want = symbol ?? cur?.symbol ?? null;
  const inst = want ? ws.instruments.find((i) => norm(i.symbol) === norm(want)) : undefined;
  if (!inst) return { reason: `${want ?? 'That symbol'} is not available here. Loaded: ${ws.instruments.map((i) => i.symbol).join(', ') || 'none'}.` };
  const iv = interval ?? cur?.interval ?? null;
  const def = iv ? intervalDef(iv) : undefined;
  const opt =
    inst.seriesOptions.find((o) => o.interval === iv) ??
    (def ? inst.seriesOptions.find((o) => (def.names as readonly string[]).includes(o.interval)) : undefined) ??
    (interval === null ? inst.seriesOptions[0] : undefined);
  if (!opt) return { reason: `${inst.symbol} has no ${iv ?? ''} chart here. It has ${inst.seriesOptions.map((o) => intervalLabel(o.interval)).join(', ')}.` };
  return { seriesKey: opt.seriesKey, label: `${inst.symbol} ${intervalLabel(opt.interval)}` };
}

/** What the analyst may switch to, for its context. */
export function availableLine(): string | null {
  const items = useWorkspace.getState().instruments;
  if (!items.length) return null;
  const ivs = [...new Set(items.flatMap((i) => i.seriesOptions.map((o) => o.interval)))];
  return `Series you can switch to: ${items.map((i) => i.symbol).join(', ')}; timeframes ${ivs.join(', ')}.`;
}

function indicator(a: Extract<AgentAction, { kind: 'indicator' }>): Applied {
  const name = `${NAMES[a.indicator]}${a.indicator === 'volume' ? '' : ` ${a.period ?? DEFAULT_PERIOD[a.indicator]}`}`;
  if (a.op === 'remove') {
    const items = useIndicators.getState().items;
    const hit = items.filter((s) => s.kind === a.indicator && (a.period === null || !('period' in s) || s.period === a.period));
    if (!hit.length) return { ok: false, text: `${NAMES[a.indicator]}${a.period ? ` ${a.period}` : ''} is not on the chart.` };
    for (const s of hit) removeIndicator(s.id);
    return { ok: true, text: `Removed ${hit.length > 1 ? `${hit.length} ${NAMES[a.indicator]} lines` : name}` };
  }
  const period = a.period ?? DEFAULT_PERIOD[a.indicator] ?? 20;
  const draft: IndicatorDraft =
    a.indicator === 'volume' ? { kind: 'volume' }
    : a.indicator === 'rsi' ? { kind: 'rsi', period }
    : a.indicator === 'bbands' ? { kind: 'bbands', period, k: a.k ?? '2' }
    : { kind: a.indicator, period };
  const reason = addIndicator(draft);
  if (reason === 'That indicator is already on the chart.') return { ok: true, text: `${name} is already on` };
  return reason ? { ok: false, text: `${name}: ${reason}` } : { ok: true, text: `Added ${name}` };
}

/** Sets the chart's bell at this level (if it is not on already). Returns false when there is no live price yet. */
function bell(price: string, label: string): boolean {
  const id = `ai:${price}`;
  if (alertsFor(useAlerts.getState().bySeries).some((x) => x.id === id)) return true;
  return toggleAlert(id, Number(price), `${label} ${price}`);
}

async function savePhone(a: Extract<AgentAction, { kind: 'phone' }>): Promise<Applied> {
  try {
    await savePhoneNumber(a.number);
    return { ok: true, text: `Saved your number (${usePhone.getState().number ?? 'for calls'}) for phone calls` };
  } catch (err) {
    return { ok: false, text: `The number was not saved: ${phoneProblem(err)}` };
  }
}

/** "@call": the chart's bell plus a server-side alert that phones the person (it rings even with this tab closed). */
async function callAlert(a: Extract<AgentAction, { kind: 'call' }>, seriesKey: string, onThisChart: boolean): Promise<Applied> {
  if (onThisChart) bell(a.price, a.label);
  const p = usePhone.getState();
  if (!p.enabled) return { ok: false, text: `Phone calls are not set up on this server, so the alert at ${a.price} only chimes.` };
  if (!p.number) return keepPending(a, seriesKey, onThisChart);
  try {
    await armPhoneAlert(seriesKey, a.price, a.label);
    return { ok: true, text: `Phone alert set: I'll call ${p.number} when the price crosses ${a.price}` };
  } catch (err) {
    return { ok: false, text: `The phone alert was not set: ${phoneProblem(err)}` };
  }
}

async function remind(a: Extract<AgentAction, { kind: 'remind' }>): Promise<Applied> {
  const p = usePhone.getState();
  if (!p.enabled) return { ok: false, text: 'Phone calls are not set up on this server, so I cannot call with a reminder.' };
  if (!p.number) return keepPending(a, '', false);
  try {
    const r = await addPhoneReminder(a.minutes, a.text);
    const at = new Date(r.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return { ok: true, text: `Reminder call at ${at}: "${r.text}"` };
  } catch (err) {
    return { ok: false, text: `The reminder was not set: ${phoneProblem(err)}` };
  }
}

/**
 * Applies an answer's actions in order. A series switch is applied last (the others act on the chart the answer was
 * about) and is awaited, so its outcome is known. Returns one line per action.
 */
export async function applyActions(actions: readonly AgentAction[] | undefined, answeredSeriesKey: string): Promise<Applied[]> {
  if (!actions?.length) return [];
  const out: Applied[] = [];
  const sameSeries = () => useWorkspace.getState().seriesKey === answeredSeriesKey;
  let switchTo: Extract<AgentAction, { kind: 'series' }> | null = null;
  // A number saved in this answer must exist before its call or reminder is set.
  const ordered = [...actions.filter((a) => a.kind === 'phone'), ...actions.filter((a) => a.kind !== 'phone')];
  for (const a of ordered) {
    if (a.kind === 'series') {
      switchTo = a;
      continue;
    }
    // Phone actions do not depend on what the chart shows now (a call alert is bound to the series it was set on).
    if (a.kind === 'phone') {
      const saved = await savePhone(a);
      out.push(saved);
      // A number given in a later message completes what was asked before, unless this answer sets it up itself.
      if (saved.ok && !actions.some((x) => x.kind === 'call' || x.kind === 'remind')) out.push(...(await replayPending()));
      continue;
    }
    if (a.kind === 'remind') {
      out.push(await remind(a));
      continue;
    }
    if (a.kind === 'call') {
      out.push(await callAlert(a, answeredSeriesKey, sameSeries()));
      continue;
    }
    if (!sameSeries()) {
      out.push({ ok: false, text: 'The chart changed before this answer arrived, so its other changes were skipped.' });
      break;
    }
    const chart = getChart();
    switch (a.kind) {
      case 'indicator':
        out.push(indicator(a));
        break;
      case 'zoom':
        if (!chart) break;
        if (a.to === 'all') chart.fitContent();
        else if (a.to === 'latest') returnToLatest();
        else if (a.to === 'bars' && a.bars) chart.showLast(a.bars);
        else if (a.to === 'bar' && a.barId) chart.scrollToBar(a.barId);
        out.push({ ok: true, text: a.to === 'all' ? 'Showing all loaded candles' : a.to === 'latest' ? 'Back to the latest candle' : a.to === 'bars' ? `Showing the last ${a.bars} candles` : 'Scrolled to that candle' });
        break;
      case 'alert': {
        const id = `ai:${a.price}`;
        if (alertsFor(useAlerts.getState().bySeries).some((x) => x.id === id)) {
          out.push({ ok: true, text: `Alert at ${a.price} is already set` });
          break;
        }
        const on = bell(a.price, a.label);
        out.push(on ? { ok: true, text: `Alert set at ${a.price}: you'll hear a chime when price crosses it` } : { ok: false, text: 'The alert could not be set (no live price yet).' });
        break;
      }
      case 'scan': {
        const period = a.period ?? useWorkspace.getState().draft.period;
        setDraft({ family: 'sma_cross', period, direction: a.direction });
        const r = await runRule();
        out.push(r ? { ok: true, text: `Scanned for ${a.direction === 'up' ? 'upward' : 'downward'} SMA ${period} crossings: results are on the chart` } : { ok: false, text: 'The scan could not run on this chart.' });
        break;
      }
      case 'echoes': {
        const r = showEchoes({ window: a.window, horizon: a.horizon });
        out.push(r?.status === 'complete' ? { ok: true, text: `Showing ${r.echoes.length} echoes of the last ${r.window} candles` } : { ok: false, text: 'Not enough history for echoes yet. Zoom out to load more.' });
        break;
      }
    }
  }
  if (switchTo) {
    const target = findSeries(switchTo.symbol, switchTo.interval);
    if ('reason' in target) out.push({ ok: false, text: target.reason });
    else if (target.seriesKey === useWorkspace.getState().seriesKey) out.push({ ok: true, text: `Already on ${target.label}` });
    else {
      await selectSeries(target.seriesKey);
      const done = useWorkspace.getState().seriesKey === target.seriesKey;
      out.push(done ? { ok: true, text: `Switched to ${target.label}` } : { ok: false, text: `Could not switch to ${target.label}.` });
    }
  }
  return out;
}

// Test hook for headless checks: switch series the way an action does.
exposeForTests({
  __traceSwitch: async (symbol: string | null, interval: string | null = null) => {
    const t = findSeries(symbol, interval);
    if ('reason' in t) return false;
    await selectSeries(t.seriesKey);
    return useWorkspace.getState().seriesKey === t.seriesKey;
  },
});
