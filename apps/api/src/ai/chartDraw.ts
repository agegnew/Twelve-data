// Price levels for Ask Trace (observed swing highs and lows near the last close, with exact gaps) and the drawing
// directives the analyst may append to its answer. Every drawn price must be an observed price, a fact value or a
// number from the person's message; anything else is not drawn.
import type { AgentDrawing, AgentFact, Bar, DrawTone } from '@trace/contracts';
import DecimalBase from 'decimal.js';

const D = DecimalBase.clone({ precision: 40 });
type Dec = InstanceType<typeof D>;
const PIVOT = 5;
const PER_SIDE = 3;
const RECENT = 60;
const MAX_DRAWINGS = 8;

function when(b: Bar): string {
  return b.time.kind === 'instant' ? `${b.time.timestamp.slice(0, 16).replace('T', ' ')} UTC` : b.time.date;
}

const cache = new Map<string, AgentFact[]>();

/** Nearest swing highs above and swing lows below the last close, the recent range, and exact gaps to each level. */
export function levelFacts(snapshotId: string, bars: readonly Bar[], unit: string): AgentFact[] {
  const hit = cache.get(snapshotId);
  if (hit) return hit;
  const out: AgentFact[] = [];
  const n = bars.length;
  if (n >= 2 * PIVOT + 2) {
    const last = new D(bars[n - 1]!.close);
    const H = bars.map((b) => new D(b.high));
    const L = bars.map((b) => new D(b.low));
    const highs: Array<{ v: Dec; i: number }> = [];
    const lows: Array<{ v: Dec; i: number }> = [];
    for (let i = PIVOT; i < n - PIVOT; i++) {
      let isHigh = true;
      let isLow = true;
      for (let j = i - PIVOT; j <= i + PIVOT && (isHigh || isLow); j++) {
        if (j === i) continue;
        if (j < i ? H[j]!.gte(H[i]!) : H[j]!.gt(H[i]!)) isHigh = false;
        if (j < i ? L[j]!.lte(L[i]!) : L[j]!.lt(L[i]!)) isLow = false;
      }
      if (isHigh && H[i]!.gt(last)) highs.push({ v: H[i]!, i });
      if (isLow && L[i]!.lt(last)) lows.push({ v: L[i]!, i });
    }
    const pick = (xs: typeof highs, asc: boolean) => {
      const seen = new Set<string>();
      return xs
        .sort((a, b) => (asc ? a.v.cmp(b.v) : b.v.cmp(a.v)) || b.i - a.i)
        .filter((x) => !seen.has(x.v.toString()) && seen.add(x.v.toString()))
        .slice(0, PER_SIDE);
    };
    const push = (id: string, label: string, v: Dec, i: number) => {
      out.push({ id, label, value: v.toString(), unit, barIds: [bars[i]!.id] });
      const gap = v.minus(last);
      out.push({ id: `${id}Gap`, label: `${label}: distance from the last close`, value: gap.toString(), unit, barIds: [bars[i]!.id, bars[n - 1]!.id] });
      if (!last.isZero()) out.push({ id: `${id}GapPct`, label: `${label}: distance from the last close in percent`, value: gap.div(last).times(100).toDecimalPlaces(3).toString(), unit: '%', barIds: [bars[i]!.id, bars[n - 1]!.id] });
    };
    pick(highs, true).forEach((x, k) => push(`resistance${k + 1}`, `Swing high ${k + 1} above the last close (bar ${bars[x.i]!.id}, ${when(bars[x.i]!)})`, x.v, x.i));
    pick(lows, false).forEach((x, k) => push(`support${k + 1}`, `Swing low ${k + 1} below the last close (bar ${bars[x.i]!.id}, ${when(bars[x.i]!)})`, x.v, x.i));
    const from = Math.max(0, n - RECENT);
    let hi = from;
    let lo = from;
    for (let i = from; i < n; i++) {
      if (H[i]!.gte(H[hi]!)) hi = i;
      if (L[i]!.lte(L[lo]!)) lo = i;
    }
    push('recentHigh', `Highest high of the last ${n - from} bars (bar ${bars[hi]!.id}, ${when(bars[hi]!)})`, H[hi]!, hi);
    push('recentLow', `Lowest low of the last ${n - from} bars (bar ${bars[lo]!.id}, ${when(bars[lo]!)})`, L[lo]!, lo);
  }
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  cache.set(snapshotId, out);
  return out;
}

const DIRECTIVE = /^[ \t]*@(line|zone|trend|circle|box|arrow|highlight|text|note|mark|path)[ \t]+(.+)$/gim;
const TONE_WORDS: Record<string, DrawTone> = {
  support: 'support', resistance: 'resistance', level: 'level', bull: 'bull', bullish: 'bull', green: 'bull',
  bear: 'bear', bearish: 'bear', red: 'bear', note: 'note', neutral: 'level',
};
const NUM = /^-?\d[\d,]*(?:\.\d+)?$/;
const OHLC = new Set(['open', 'high', 'low', 'close']);

export type Ctx = {
  ledger: readonly AgentFact[];
  bars: readonly Bar[];
  index: ReadonlyMap<string, number>;
  message: string;
  /** The person's earlier messages in this conversation: a phone number they gave a turn ago may still be saved. */
  personEarlier?: string;
};

/** Removes drawing directives from the answer and returns the valid ones (at most MAX_DRAWINGS). */
export function extractDrawings(answer: string, ctx: Ctx): { text: string; drawings: AgentDrawing[]; clear: boolean } {
  const found: Array<[string, string]> = [];
  let clear = false;
  const text = answer.replace(/^[ \t]*@clear\b.*$/gim, () => {
    clear = true;
    return '';
  }).replace(DIRECTIVE, (_m, kind: string, rest: string) => {
    found.push([kind.toLowerCase(), rest.trim()]);
    return '';
  });
  if (!found.length) return { text: clear ? text.replace(/\n{3,}/g, '\n\n').trim() : answer, drawings: [], clear };
  const drawings: AgentDrawing[] = [];
  for (const [kind, rest] of found) {
    if (drawings.length >= MAX_DRAWINGS) break;
    const d = parseDirective(kind === 'note' ? 'text' : kind === 'mark' ? 'arrow' : kind, rest, ctx);
    if (d) drawings.push(d);
  }
  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), drawings, clear };
}

/** A candle reference as the analyst writes it (id, last, last-N, last+N, HH:MM UTC, a date) to a bar index. */
export function barRef(tok: string | undefined, ctx: Ctx): number | null {
  const n = ctx.bars.length;
  if (!n) return null;
  if (!tok) return null;
  const t = tok.replace(/[,;]$/, '');
  if (ctx.index.has(t)) return ctx.index.get(t)!;
  const rel = /^last(?:\s*-\s*(\d+))?$/i.exec(t);
  if (rel) return Math.max(0, n - 1 - Number(rel[1] ?? 0));
  const ahead = /^last\s*\+\s*(\d{1,3})$/i.exec(t);
  if (ahead) return n - 1 + Math.min(200, Number(ahead[1]));
  const hm = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (hm) {
    const want = `${hm[1]!.padStart(2, '0')}:${hm[2]}`;
    for (let i = n - 1; i >= 0; i--) {
      const b = ctx.bars[i]!;
      if (b.time.kind === 'instant' && b.time.timestamp.slice(11, 16) === want) return i;
    }
    return null;
  }
  const day = /^(\d{4}-\d{2}-\d{2})/.exec(t);
  if (day) {
    for (let i = n - 1; i >= 0; i--) {
      const b = ctx.bars[i]!;
      if ((b.time.kind === 'session_date' ? b.time.date : b.time.timestamp.slice(0, 10)) === day[1]) return i;
    }
  }
  return null;
}

function parseDirective(kind: string, rest: string, ctx: Ctx): AgentDrawing | null {
  const n = ctx.bars.length;
  if (!n) return null;
  const words = rest.split(/\s+/).filter(Boolean);
  let pos = 0;
  let lastBar: number | null = null;
  let tone: DrawTone | null = null;
  let direction: 'up' | 'down' | null = null;

  const barAt = (tok: string | undefined): number | null => barRef(tok, ctx);
  const idOf = (i: number) => (i < n ? ctx.bars[i]!.id : `${ctx.bars[n - 1]!.id}+${i - (n - 1)}`);
  const real = (i: number) => Math.min(i, n - 1);
  const takeBar = (): number | null => {
    // "last - 3" / "last + 3" may arrive as three words.
    if (/^last$/i.test(words[pos] ?? '') && (words[pos + 1] === '-' || words[pos + 1] === '+') && /^\d+$/.test(words[pos + 2] ?? '')) {
      const i = barAt(`last${words[pos + 1]}${words[pos + 2]}`);
      pos += 3;
      return (lastBar = i);
    }
    const i = barAt(words[pos]);
    if (i !== null) {
      pos += 1;
      lastBar = i;
    }
    return i;
  };
  const takePrice = (): string | null => {
    const tok = words[pos];
    if (!tok) return null;
    const v = priceOf(tok, lastBar === null ? null : real(lastBar), ctx);
    if (v !== null) pos += 1;
    return v;
  };
  const takeFlags = () => {
    for (;;) {
      const w = (words[pos] ?? '').toLowerCase();
      if ((kind === 'arrow' && (w === 'up' || w === 'down')) && direction === null) {
        direction = w;
        pos += 1;
      } else if (TONE_WORDS[w] && tone === null) {
        tone = TONE_WORDS[w]!;
        pos += 1;
      } else return;
    }
  };
  const label = () => words.slice(pos).join(' ').replace(/[{}[\]@]/g, '').trim().slice(0, 48);
  const range = (a: number, b: number) => (a <= b ? [a, b] : [b, a]) as [number, number];

  switch (kind) {
    case 'line': {
      const p = takePrice();
      takeFlags();
      return p ? { kind: 'line', price: p, tone: tone ?? 'level', label: label() || 'Level' } : null;
    }
    case 'zone': {
      const a = takePrice();
      const b = takePrice();
      takeFlags();
      if (!a || !b) return null;
      const [lo, hi] = new D(a).lte(b) ? [a, b] : [b, a];
      return { kind: 'zone', from: lo, to: hi, tone: tone ?? 'level', label: label() || 'Zone' };
    }
    case 'trend': {
      const ia = takeBar();
      const pa = takePrice();
      const ib = takeBar();
      const pb = takePrice();
      takeFlags();
      if (ia === null || ib === null || !pa || !pb || ia === ib) return null;
      return { kind: 'trend', fromBarId: idOf(ia), fromPrice: pa, toBarId: idOf(ib), toPrice: pb, label: label() };
    }
    case 'circle': {
      const i = takeBar();
      if (i === null) return null;
      const j = takeBar();
      const p = takePrice();
      const q = p ? takePrice() : null;
      takeFlags();
      const out: AgentDrawing = { kind: 'circle', barId: idOf(i), price: q ? null : p, tone: tone ?? 'note', label: label() };
      if (j !== null && j !== i) {
        const [a, b] = range(i, j);
        out.barId = idOf(a);
        out.toBarId = idOf(b);
      }
      if (p && q) {
        const [lo, hi] = new D(p).lte(q) ? [p, q] : [q, p];
        out.low = lo;
        out.high = hi;
      }
      return out;
    }
    case 'path': {
      const points: Array<{ barId: string; price: string }> = [];
      while (points.length < 12) {
        const save = pos;
        const i = takeBar();
        const p = i === null ? null : takePrice();
        if (i === null || !p) {
          pos = save;
          break;
        }
        points.push({ barId: idOf(i), price: p });
      }
      takeFlags();
      return points.length >= 2 ? { kind: 'path', points, tone: tone ?? 'level', label: label() } : null;
    }
    case 'box':
    case 'highlight': {
      const ia0 = takeBar();
      if (ia0 === null) return null;
      const ib0 = takeBar() ?? ia0;
      const [a, b] = range(real(ia0), real(ib0));
      if (kind === 'highlight') {
        takeFlags();
        return { kind: 'highlight', fromBarId: ctx.bars[a]!.id, toBarId: ctx.bars[b]!.id, tone: tone ?? 'note', label: label() };
      }
      let lo = takePrice();
      let hi = takePrice();
      takeFlags();
      if (!lo || !hi) {
        // Default: the observed low and high of the boxed bars.
        let l = new D(ctx.bars[a]!.low);
        let h = new D(ctx.bars[a]!.high);
        for (let k = a; k <= b; k++) {
          if (new D(ctx.bars[k]!.low).lt(l)) l = new D(ctx.bars[k]!.low);
          if (new D(ctx.bars[k]!.high).gt(h)) h = new D(ctx.bars[k]!.high);
        }
        lo = l.toString();
        hi = h.toString();
      }
      if (new D(lo).gt(hi)) [lo, hi] = [hi, lo];
      return { kind: 'box', fromBarId: ctx.bars[a]!.id, toBarId: ctx.bars[b]!.id, low: lo, high: hi, tone: tone ?? 'note', label: label() };
    }
    case 'arrow': {
      const i0 = takeBar();
      if (i0 === null) return null;
      const i = real(i0);
      takeFlags();
      const dir: 'up' | 'down' = direction ?? (tone === 'bear' || tone === 'resistance' ? 'down' : 'up');
      const bar = ctx.bars[i]!;
      return { kind: 'arrow', barId: bar.id, price: new D(dir === 'up' ? bar.low : bar.high).toString(), direction: dir, tone: tone ?? (dir === 'up' ? 'bull' : 'bear'), label: label() };
    }
    case 'text': {
      const i0 = takeBar();
      if (i0 === null) return null;
      const i = real(i0);
      const p = takePrice() ?? new D(ctx.bars[i]!.high).toString();
      takeFlags();
      const l = label();
      return l ? { kind: 'text', barId: ctx.bars[i]!.id, price: p, tone: tone ?? 'note', label: l } : null;
    }
  }
  return null;
}

let observedFor: { bars: readonly Bar[]; set: Set<string> } | null = null;

/** A fact token, high/low/open/close of the referenced bar, or a number observed in the snapshot, the facts or the question. */
/** A price as the analyst writes it ({{fact:id}}, open/high/low/close of `bar`, or an observed or quoted number). */
export function priceOf(tok: string, bar: number | null, ctx: Ctx): string | null {
  const t = tok.replace(/[,;]$/, '');
  const f = /^\{\{fact:([A-Za-z0-9_.]+)\}\}$/.exec(t);
  if (f) {
    const fact = ctx.ledger.find((x) => x.id === f[1]);
    return fact && fact.unit !== '%' ? safe(fact.value) : null;
  }
  const w = t.toLowerCase();
  if (OHLC.has(w) && bar !== null) return safe(ctx.bars[bar]![w as 'open' | 'high' | 'low' | 'close']);
  if (!NUM.test(t)) return null;
  const v = safe(t.replace(/,/g, ''));
  if (!v) return null;
  if (observedFor?.bars !== ctx.bars) {
    const set = new Set<string>();
    for (const b of ctx.bars) for (const x of [b.open, b.high, b.low, b.close]) set.add(safe(x) ?? '');
    observedFor = { bars: ctx.bars, set };
  }
  const msg = new Set((ctx.message.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((m) => safe(m.replace(/,/g, '')) ?? ''));
  const facts = new Set(ctx.ledger.filter((x) => x.unit !== '%').map((x) => safe(x.value) ?? ''));
  return observedFor.set.has(v) || msg.has(v) || facts.has(v) ? v : null;
}

function safe(x: string): string | null {
  try {
    return new D(x).toString();
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ chart read

const sma = (xs: readonly number[], end: number, len: number): number | null => {
  if (end + 1 < len) return null;
  let s = 0;
  for (let i = end - len + 1; i <= end; i++) s += xs[i]!;
  return s / len;
};

/**
 * Trace's plain-language read of the chart (words only, no numbers), plus notable candles with their ids, so the
 * analyst can form a view and point at candles without a tool call. Qualitative: floating point is fine here.
 */
export function chartRead(bars: readonly Bar[], ledger: readonly AgentFact[]): string {
  const n = bars.length;
  if (n < 30) return '- Not enough bars for a read yet.';
  const c = bars.map((b) => Number(b.close));
  const h = bars.map((b) => Number(b.high));
  const l = bars.map((b) => Number(b.low));
  const o = bars.map((b) => Number(b.open));
  const last = n - 1;
  const lines: string[] = [];

  const s20 = sma(c, last, 20);
  const s20prev = sma(c, last - 10, 20);
  const s50 = sma(c, last, 50);
  const slope = s20 !== null && s20prev !== null ? (s20 - s20prev) / s20prev : 0;
  const above20 = s20 !== null && c[last]! > s20;
  const above50 = s50 !== null && c[last]! > s50;
  const dir = slope > 0.0005 ? 'rising' : slope < -0.0005 ? 'falling' : 'flat';
  const trend = above20 && (s50 === null || above50) && dir === 'rising' ? 'up' : !above20 && (s50 === null || !above50) && dir === 'falling' ? 'down' : 'sideways / mixed';
  lines.push(`- Trend: ${trend}. Price is ${above20 ? 'above' : 'below'} its 20-bar average${s50 !== null ? ` and ${above50 ? 'above' : 'below'} its 50-bar average` : ''}; the 20-bar average is ${dir}.`);

  // Market structure from the last swing points (any side of price).
  const piv: Array<{ i: number; hi: boolean; v: number }> = [];
  for (let i = PIVOT; i < n - PIVOT; i++) {
    let isH = true;
    let isL = true;
    for (let j = i - PIVOT; j <= i + PIVOT; j++) {
      if (j === i) continue;
      if (h[j]! > h[i]!) isH = false;
      if (l[j]! < l[i]!) isL = false;
    }
    if (isH) piv.push({ i, hi: true, v: h[i]! });
    if (isL) piv.push({ i, hi: false, v: l[i]! });
  }
  const hs = piv.filter((p) => p.hi).slice(-2);
  const ls = piv.filter((p) => !p.hi).slice(-2);
  if (hs.length === 2 && ls.length === 2) {
    const hh = hs[1]!.v > hs[0]!.v;
    const hl = ls[1]!.v > ls[0]!.v;
    lines.push(`- Structure: ${hh && hl ? 'higher highs and higher lows (buyers in control)' : !hh && !hl ? 'lower highs and lower lows (sellers in control)' : hh ? 'higher highs but lower lows (widening, choppy)' : 'lower highs but higher lows (tightening, a squeeze)'}.`);
  }

  const rsi = ledger.find((f) => /^rsi\d+$/.test(f.id));
  if (rsi) {
    const r = Number(rsi.value);
    lines.push(`- Momentum (RSI): ${r >= 70 ? 'overbought, stretched up' : r <= 30 ? 'oversold, stretched down' : r >= 55 ? 'positive' : r <= 45 ? 'weak' : 'neutral'}.`);
  }

  const tr = (i: number) => Math.max(h[i]! - l[i]!, Math.abs(h[i]! - c[i - 1]!), Math.abs(l[i]! - c[i - 1]!));
  const atr = (end: number, len: number) => {
    let s = 0;
    for (let i = end - len + 1; i <= end; i++) s += tr(i);
    return s / len;
  };
  if (n > 110) {
    const ratio = atr(last, 14) / atr(last, 100);
    lines.push(`- Volatility: ${ratio > 1.3 ? 'candles are bigger than usual (expanding)' : ratio < 0.7 ? 'candles are smaller than usual (quiet, coiling)' : 'normal'}.`);
  }

  const from = Math.max(0, n - 100);
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = from; i < n; i++) {
    hi = Math.max(hi, h[i]!);
    lo = Math.min(lo, l[i]!);
  }
  const pos = hi > lo ? (c[last]! - lo) / (hi - lo) : 0.5;
  lines.push(`- Position: ${pos > 0.8 ? 'near the top' : pos < 0.2 ? 'near the bottom' : pos > 0.6 ? 'in the upper half' : pos < 0.4 ? 'in the lower half' : 'in the middle'} of the last ${n - from} bars' range.`);

  const k = Math.min(15, last);
  const move = (c[last]! - c[last - k]!) / Math.max(1e-12, atr(last, Math.min(14, last)));
  lines.push(`- Last ${k} bars: ${move > 3 ? 'a strong push up' : move > 1 ? 'drifting up' : move < -3 ? 'a strong drop' : move < -1 ? 'drifting down' : 'mostly flat'}.`);

  const vol = bars.map((b) => (b.volume === null ? NaN : Number(b.volume)));
  if (vol.slice(-50).every(Number.isFinite) && n > 50) {
    const recent = vol.slice(-5).reduce((a, b) => a + b, 0) / 5;
    const base = vol.slice(-50).reduce((a, b) => a + b, 0) / 50;
    if (base > 0) lines.push(`- Volume: ${recent > base * 1.5 ? 'heavier than usual' : recent < base * 0.6 ? 'lighter than usual' : 'normal'}.`);
  }

  // Notable candles in the last 200 bars, by id, so "circle the biggest candle" needs no tool.
  const w0 = Math.max(1, n - 200);
  let up = w0;
  let down = w0;
  let wide = w0;
  for (let i = w0; i < n; i++) {
    if (c[i]! - o[i]! > c[up]! - o[up]!) up = i;
    if (o[i]! - c[i]! > o[down]! - c[down]!) down = i;
    if (h[i]! - l[i]! > h[wide]! - l[wide]!) wide = i;
  }
  const at = (i: number) => `${bars[i]!.id} (${when(bars[i]!)})`;
  lines.push('', 'Notable candles (use these ids when drawing):', `- latest: ${at(last)}`, `- biggest up candle: ${at(up)}`, `- biggest down candle: ${at(down)}`, `- widest range candle: ${at(wide)}`);
  if (hs.length) lines.push(`- last swing high: ${at(hs[hs.length - 1]!.i)}`);
  if (ls.length) lines.push(`- last swing low: ${at(ls[ls.length - 1]!.i)}`);
  return lines.join('\n');
}
