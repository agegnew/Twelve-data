// Time-axis labels: pick the smallest "round" step (1m, 5m, 15m, 1h, 1D, 1M, 1Y, …) whose labels stay readable at
// the current zoom, then label day, month and year boundaries more prominently. Pure date math, UTC or local.
import { DAY, HOUR, MINUTE } from './interval.ts';

export type TimeZoneMode = 'utc' | 'local';
export interface TimeTick {
  time: number;
  label: string;
  /** Day/month/year boundary: drawn brighter. */
  major: boolean;
}

const STEPS = [MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY];
const MONTH_STEPS = [1, 3, 6, 12];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const two = (n: number) => (n < 10 ? `0${n}` : String(n));

export interface DateParts {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

export function parts(t: number, tz: TimeZoneMode): DateParts {
  const d = new Date(t);
  return tz === 'utc'
    ? { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }
    : { y: d.getFullYear(), mo: d.getMonth(), d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds() };
}

/** Offset (ms) between the zone's wall clock and UTC at t; 0 for UTC. */
function offsetAt(t: number, tz: TimeZoneMode): number {
  return tz === 'utc' ? 0 : -new Date(t).getTimezoneOffset() * MINUTE;
}

export function formatTime(t: number, tz: TimeZoneMode, withSeconds = false): string {
  const p = parts(t, tz);
  return `${two(p.h)}:${two(p.mi)}${withSeconds ? `:${two(p.s)}` : ''}`;
}

export function formatDate(t: number, tz: TimeZoneMode): string {
  const p = parts(t, tz);
  return `${p.d} ${MONTHS[p.mo]} '${String(p.y).slice(2)}`;
}

/** Full label for the crosshair: "Sat 13 Dec '26  14:32" (intraday) or "13 Dec '26" (daily and above). */
export function formatCrosshair(t: number, intervalMs: number, tz: TimeZoneMode): string {
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][tz === 'utc' ? new Date(t).getUTCDay() : new Date(t).getDay()];
  return intervalMs >= DAY ? `${day} ${formatDate(t, tz)}` : `${day} ${formatDate(t, tz)}  ${formatTime(t, tz, intervalMs < MINUTE)}`;
}

/** Ticks for the time range [t0, t1] drawn over `widthPx`, with labels at least `minPx` apart. */
export function timeTicks(t0: number, t1: number, widthPx: number, tz: TimeZoneMode, minPx = 90): TimeTick[] {
  if (!(t1 > t0) || !(widthPx > 0)) return [];
  const msPerPx = (t1 - t0) / widthPx;
  const want = msPerPx * minPx;
  const step = STEPS.find((s) => s >= want);
  const out: TimeTick[] = [];
  if (step !== undefined) {
    // Align to the zone's wall clock, so "00:00" means local midnight in local mode.
    const off = offsetAt(t0, tz);
    let t = Math.ceil((t0 + off) / step) * step - off;
    for (let i = 0; t <= t1 && i < 500; i++, t += step) {
      const p = parts(t, tz);
      const dayStart = p.h === 0 && p.mi === 0;
      if (step >= DAY || dayStart) {
        const monthStart = p.d === 1;
        out.push({ time: t, label: monthStart ? (p.mo === 0 ? String(p.y) : MONTHS[p.mo]!) : `${p.d} ${MONTHS[p.mo]}`, major: true });
      } else out.push({ time: t, label: `${two(p.h)}:${two(p.mi)}`, major: false });
    }
    return out;
  }
  // Months and years.
  const months = MONTH_STEPS.find((m) => m * 30 * DAY >= want) ?? 12 * Math.ceil(want / (365 * DAY));
  const p0 = parts(t0, tz);
  let y = p0.y;
  let m = Math.ceil(p0.mo / months) * months;
  for (let i = 0; i < 500; i++) {
    if (m >= 12) {
      y += Math.floor(m / 12);
      m %= 12;
    }
    const t = tz === 'utc' ? Date.UTC(y, m, 1) : new Date(y, m, 1).getTime();
    if (t > t1) break;
    if (t >= t0) out.push({ time: t, label: m === 0 ? String(y) : MONTHS[m]!, major: m === 0 });
    m += months;
  }
  return out;
}
