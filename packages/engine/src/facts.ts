// Deterministic chart facts for agents and humans: what is on this chart, computed by the engine, no LLM.
// Every number is an exact decimal string; display code may round, but nothing here is decided by rounding.
import type { Bar, Indicator, Policy } from '@trace/contracts';
import { D, exactContext, parseDecimal, toDecimalString, type Dec } from './decimal.ts';
import { bollingerSeries, emaSeries, rsiSeries } from './indicators.ts';
import { nextCloseBoundary } from './nextClose.ts';
import { evaluateSmaCrossBoth, isEligible, smaSeries } from './smaCross.ts';

export interface ChartFactsInput {
  bars: readonly Bar[];
  unit: string;
  smaPeriod: number;
  rsiPeriod: number;
  policy: Policy;
  /** How many of the most recent cross events to list (each with exact operands). */
  maxEvents: number;
  /** Extra indicators whose last values become facts (e.g. ema:50, bbands:20:2). */
  indicators?: readonly Indicator[];
}

export interface ChartEvent {
  kind: 'sma_cross_up' | 'sma_cross_down';
  barId: string;
  barIndex: number;
  barsAgo: number;
  previousClose: string;
  previousSma: string;
  currentClose: string;
  currentSma: string;
}

/** One citable number. Agents refer to it as {{fact:<id>}}; the service substitutes `value` verbatim. */
export interface Fact {
  id: string;
  label: string;
  value: string;
  unit: string;
  barIds: string[];
}

export interface ChartFacts {
  barCount: number;
  firstBarId: string | null;
  lastBarId: string | null;
  /** Last bar, which may still be forming. */
  last: { barId: string; close: string; open: string; high: string; low: string; forming: boolean } | null;
  /** Last bar that is ended and provider-reconciled (the one rules evaluate). */
  lastSettled: { barId: string; close: string } | null;
  changeOverWindow: { fromBarId: string; toBarId: string; change: string; changePct: string | null } | null;
  range: { high: string; highBarId: string; low: string; lowBarId: string } | null;
  sma: {
    period: number;
    value: string | null;
    gap: string | null;
    gapPct: string | null;
    position: 'above' | 'at' | 'below' | 'insufficient_data' | 'unavailable';
  };
  rsi: { period: number; value: string | null };
  nextClose: { period: number; anchorBarId: string | null; boundary: string | null; priorPosition: string } | null;
  events: ChartEvent[];
  crossCounts: { up: number; down: number; evaluated: number; insufficient: number };
  ledger: Fact[];
}

/**
 * 100·num/den with a single rounding. A zero or negative base has no meaningful percentage (the sign would invert),
 * so it is null, like the return rule's NONPOSITIVE_BASELINE. num must be exact (it is scaled before dividing).
 */
const pct = (num: Dec, den: Dec): string | null => (den.greaterThan(0) ? toDecimalString(new D(num.times(100)).div(den)) : null);

/**
 * Fact-id prefix for a Bollinger band: `bb{period}` for the default multiplier (k = 2, however written: "2", "2.0"),
 * otherwise `bb{period}k{k}` with k normalized as a decimal (e.g. bb20k2.5). Ids are then `<prefix>.upper|mid|lower`.
 */
export function bollingerFactPrefix(period: number, k: string): string {
  let norm = k;
  try {
    const d = new D(k);
    if (d.isFinite()) norm = d.toString();
  } catch {
    // not a decimal at all: kept verbatim (bollingerSeries yields no values for it, so no fact uses the id)
  }
  return norm === '2' ? `bb${period}` : `bb${period}k${norm}`;
}

export function describeChart(input: ChartFactsInput): ChartFacts {
  const { bars, unit, smaPeriod: N, rsiPeriod, policy } = input;
  const n = bars.length;
  const ledger: Fact[] = [];
  const fact = (id: string, label: string, value: string | null, u: string, barIds: string[]) => {
    if (value !== null) ledger.push({ id, label, value, unit: u, barIds });
  };
  const facts: ChartFacts = {
    barCount: n,
    firstBarId: bars[0]?.id ?? null,
    lastBarId: bars[n - 1]?.id ?? null,
    last: null,
    lastSettled: null,
    changeOverWindow: null,
    range: null,
    sma: { period: N, value: null, gap: null, gapPct: null, position: 'insufficient_data' },
    rsi: { period: rsiPeriod, value: null },
    nextClose: null,
    events: [],
    crossCounts: { up: 0, down: 0, evaluated: 0, insufficient: 0 },
    ledger,
  };
  if (n === 0) return facts;

  const lastBar = bars[n - 1]!;
  facts.last = { barId: lastBar.id, close: lastBar.close, open: lastBar.open, high: lastBar.high, low: lastBar.low, forming: lastBar.quality.phase !== 'interval_ended' };
  fact('lastClose', facts.last.forming ? 'Last close (bar still forming)' : 'Last close', lastBar.close, unit, [lastBar.id]);

  const settledPolicy: Policy = { barPolicy: 'ended_provider_reconciled', gapPolicy: policy.gapPolicy };
  let settledIdx = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (isEligible(bars[i]!, settledPolicy)) {
      settledIdx = i;
      break;
    }
  }
  if (settledIdx >= 0) {
    facts.lastSettled = { barId: bars[settledIdx]!.id, close: bars[settledIdx]!.close };
    fact('lastSettledClose', 'Last completed, reconciled close', bars[settledIdx]!.close, unit, [bars[settledIdx]!.id]);
  }

  // Change over the window: first valid close to last close.
  const first = parseDecimal(bars[0]!.close);
  const lastClose = parseDecimal(lastBar.close);
  if (first && lastClose) {
    // Exact difference first, so the percentage below is rounded once.
    const change = new (exactContext([first, lastClose], 2))(lastClose).minus(first);
    facts.changeOverWindow = { fromBarId: bars[0]!.id, toBarId: lastBar.id, change: toDecimalString(new D(change)), changePct: pct(change, first) };
    fact('change', 'Change over the loaded window', facts.changeOverWindow.change, unit, [bars[0]!.id, lastBar.id]);
    fact('changePct', 'Change over the loaded window', facts.changeOverWindow.changePct, '%', [bars[0]!.id, lastBar.id]);
  }

  // Range: highest high and lowest low.
  let hi: Dec | null = null;
  let lo: Dec | null = null;
  let hiIdx = -1;
  let loIdx = -1;
  for (let i = 0; i < n; i++) {
    const h = parseDecimal(bars[i]!.high);
    const l = parseDecimal(bars[i]!.low);
    if (h && (hi === null || h.greaterThan(hi))) {
      hi = h;
      hiIdx = i;
    }
    if (l && (lo === null || l.lessThan(lo))) {
      lo = l;
      loIdx = i;
    }
  }
  if (hi && lo) {
    facts.range = { high: bars[hiIdx]!.high, highBarId: bars[hiIdx]!.id, low: bars[loIdx]!.low, lowBarId: bars[loIdx]!.id };
    fact('rangeHigh', 'Highest high in the loaded window', bars[hiIdx]!.high, unit, [bars[hiIdx]!.id]);
    fact('rangeLow', 'Lowest low in the loaded window', bars[loIdx]!.low, unit, [bars[loIdx]!.id]);
  }

  // SMA at the last bar, position by exact comparison C·N vs window sum.
  const closes = bars.map((b) => b.close);
  if (n >= N) {
    const window = bars.slice(n - N).map((b) => parseDecimal(b.close));
    if (window.some((v) => v === null) || !lastClose) facts.sma.position = 'unavailable';
    else {
      // Exact sum and C·N − sum (2N+2 terms bounds the difference), so gap and gapPct are each rounded once.
      const X = exactContext([...window, lastClose], 2 * N + 2);
      let sum: Dec = new X(0);
      for (const v of window as Dec[]) sum = sum.plus(v);
      const excess = new X(lastClose).times(N).minus(sum); // N·(C − SMA), exact
      const cmp = excess.comparedTo(0);
      facts.sma.value = toDecimalString(new D(sum).div(N));
      facts.sma.position = cmp > 0 ? 'above' : cmp === 0 ? 'at' : 'below';
      facts.sma.gap = toDecimalString(new D(excess).div(N));
      // (C − SMA)/SMA = (C·N − sum)/sum
      facts.sma.gapPct = pct(excess, sum);
      const ids = bars.slice(n - N).map((b) => b.id);
      fact('sma', `SMA${N} at the last bar`, facts.sma.value, unit, ids);
      fact('gap', `Last close minus SMA${N}`, facts.sma.gap, unit, ids);
      fact('gapPct', `Distance from SMA${N}`, facts.sma.gapPct, '%', ids);
    }
  }

  // RSI at the last bar.
  const rsi = rsiSeries(closes, rsiPeriod);
  facts.rsi.value = rsi[n - 1] ?? null;
  fact('rsi', `RSI${rsiPeriod} (Wilder) at the last bar`, facts.rsi.value, 'index', [lastBar.id]);

  // Extra indicators requested by the caller. Each fact id appears once: repeats (including the same Bollinger band
  // written with a different k spelling, e.g. 2 and 2.0) are skipped.
  const seen = new Set<string>();
  for (const ind of input.indicators ?? []) {
    if (ind.kind === 'sma' && ind.period === N) continue;
    if (ind.kind === 'rsi' && ind.period === rsiPeriod) continue;
    const key = ind.kind === 'bbands' ? bollingerFactPrefix(ind.period, ind.k) : `${ind.kind}${ind.period}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (ind.kind === 'sma') fact(key, `SMA${ind.period} at the last bar`, smaSeries(closes.slice(Math.max(0, n - ind.period)), ind.period).at(-1) ?? null, unit, [lastBar.id]);
    else if (ind.kind === 'ema') fact(key, `EMA${ind.period} at the last bar`, emaSeries(closes, ind.period)[n - 1] ?? null, unit, [lastBar.id]);
    else if (ind.kind === 'rsi') fact(key, `RSI${ind.period} at the last bar`, rsiSeries(closes, ind.period)[n - 1] ?? null, 'index', [lastBar.id]);
    else {
      const bb = bollingerSeries(closes.slice(Math.max(0, n - ind.period)), ind.period, ind.k).at(-1) ?? null;
      fact(`${key}.upper`, `Bollinger(${ind.period}, ${ind.k}) upper band`, bb?.upper ?? null, unit, [lastBar.id]);
      fact(`${key}.mid`, `Bollinger(${ind.period}, ${ind.k}) middle band`, bb?.mid ?? null, unit, [lastBar.id]);
      fact(`${key}.lower`, `Bollinger(${ind.period}, ${ind.k}) lower band`, bb?.lower ?? null, unit, [lastBar.id]);
    }
  }

  // Next completed bar boundary, anchored at the last settled bar.
  if (settledIdx >= 0 && N >= 2) {
    const b = nextCloseBoundary({ bars, anchorIndex: settledIdx, period: N, gapPolicy: policy.gapPolicy });
    facts.nextClose = { period: N, anchorBarId: b.anchorBarId, boundary: b.boundary, priorPosition: b.priorPosition };
    fact('nextCloseBoundary', `Next completed close that would sit above SMA${N} (strictly greater than)`, b.boundary, unit, b.inputBarIds);
  }

  // SMA cross events under the caller's policy, most recent first.
  const scope = { fromIndex: 0, toIndex: n - 1 };
  const { up, down } = evaluateSmaCrossBoth({ bars, period: N, scope, policy, unit });
  facts.crossCounts = { up: up.summary.matches, down: down.summary.matches, evaluated: up.summary.evaluated, insufficient: up.summary.insufficient + up.summary.unavailable };
  const events: ChartEvent[] = [];
  for (const [res, kind] of [
    [up, 'sma_cross_up'],
    [down, 'sma_cross_down'],
  ] as const) {
    for (const e of res.endpoints) {
      if (e.status !== 'match') continue;
      const op = Object.fromEntries(e.operands.map((o) => [o.name, o.value]));
      events.push({ kind, barId: e.endpointBarId, barIndex: e.endpointIndex, barsAgo: n - 1 - e.endpointIndex, previousClose: op.previousClose!, previousSma: op.previousSma!, currentClose: op.currentClose!, currentSma: op.currentSma! });
    }
  }
  events.sort((a, b) => b.barIndex - a.barIndex);
  facts.events = events.slice(0, Math.max(0, input.maxEvents));
  const lastCross = events[0];
  if (lastCross) {
    const dir = lastCross.kind === 'sma_cross_up' ? 'upward' : 'downward';
    const ids = [bars[lastCross.barIndex - 1]?.id ?? lastCross.barId, lastCross.barId];
    fact('lastCross.previousClose', `Close before the last ${dir} SMA${N} cross`, lastCross.previousClose, unit, ids);
    fact('lastCross.previousSma', `SMA${N} before the last ${dir} cross`, lastCross.previousSma, unit, ids);
    fact('lastCross.currentClose', `Close at the last ${dir} SMA${N} cross`, lastCross.currentClose, unit, ids);
    fact('lastCross.currentSma', `SMA${N} at the last ${dir} cross`, lastCross.currentSma, unit, ids);
  }
  return facts;
}

/**
 * Display formatting for text: at most `max` decimals, never used to decide anything. A nonzero value that would
 * round to 0 is shown with 2 significant digits instead, so "above by 0" cannot appear for a real difference.
 */
function show(v: string | null, max = 6): string {
  if (v === null) return 'unavailable';
  const d = parseDecimal(v);
  if (!d) return v;
  const rounded = d.toDecimalPlaces(max, D.ROUND_HALF_EVEN);
  if (rounded.isZero() && !d.isZero()) return d.toSignificantDigits(2, D.ROUND_HALF_EVEN).toString();
  return rounded.toString();
}

/** Plain-language rendering of the facts; every number in it comes from `facts`. */
export function chartFactsText(facts: ChartFacts, identity: { symbol: string; interval: string; source: string }): string {
  const lines: string[] = [];
  lines.push(`${identity.symbol} · ${identity.interval} · ${identity.source}. ${facts.barCount} bars loaded.`);
  if (facts.last) {
    lines.push(`Last close ${show(facts.last.close)}${facts.last.forming ? ' (bar still forming)' : ''}.`);
  }
  // A percentage with a zero base is unavailable; it is left out rather than printed as "(unavailable%)".
  const pctPart = (v: string | null) => (v === null ? '' : ` (${show(v, 3)}%)`);
  if (facts.changeOverWindow) {
    lines.push(`Change over the window: ${show(facts.changeOverWindow.change)}${pctPart(facts.changeOverWindow.changePct)}.`);
  }
  if (facts.range) lines.push(`Range: high ${show(facts.range.high)}, low ${show(facts.range.low)}.`);
  const s = facts.sma;
  if (s.value !== null) {
    const where = s.position === 'at' ? 'exactly at' : s.position;
    // The direction word carries the sign, so the distance is shown as a magnitude ("below … by 6.67", never "by -6.67").
    const abs = (v: string | null) => (v === null ? null : toDecimalString(new D(v).abs()));
    lines.push(`Last close is ${where} SMA${s.period} ${show(s.value)}${s.position === 'at' ? '' : ` by ${show(abs(s.gap))}${pctPart(abs(s.gapPct))}`}.`);
  } else {
    lines.push(`SMA${s.period}: ${s.position === 'unavailable' ? 'unavailable (invalid input price)' : 'not enough bars yet'}.`);
  }
  if (facts.rsi.value !== null) lines.push(`RSI${facts.rsi.period}: ${show(facts.rsi.value, 2)}.`);
  const e = facts.events[0];
  if (e) {
    const up = e.kind === 'sma_cross_up';
    lines.push(
      `Last ${up ? 'upward' : 'downward'} SMA${s.period} cross ${e.barsAgo} bar${e.barsAgo === 1 ? '' : 's'} ago (bar ${e.barId}): ` +
        `previous close ${show(e.previousClose)} ${up ? '<=' : '>='} previous SMA ${show(e.previousSma)}, ` +
        `then close ${show(e.currentClose)} ${up ? '>' : '<'} SMA ${show(e.currentSma)}.`,
    );
  } else {
    lines.push(`No SMA${s.period} crosses among ${facts.crossCounts.evaluated} evaluated bars.`);
  }
  lines.push(`Crosses in the window: ${facts.crossCounts.up} up, ${facts.crossCounts.down} down; ${facts.crossCounts.insufficient} bars could not be evaluated.`);
  if (facts.nextClose?.boundary) {
    // A strict threshold is stated with the full engine value, never display-rounded: a value rounded for display
    // could itself be above the boundary (or not), and then the sentence would be false at the number it shows.
    lines.push(`The next completed close would sit above SMA${facts.nextClose.period} only if it is greater than ${facts.nextClose.boundary}.`);
  }
  lines.push('Facts only: computed by the Trace engine with exact decimals. Not a forecast or advice.');
  return lines.join('\n');
}
