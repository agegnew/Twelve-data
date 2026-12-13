// The number firewall: the model never does arithmetic. Engine numbers enter an answer only as {{fact:<id>}} tokens,
// replaced here with the exact ledger decimal. Every other numeric literal is checked against the numbers this turn
// actually saw (tool results, the person's message, the fact values); anything else is reported as unverified.
//
// What "verified" means, exactly:
// - A literal with an explicit sign ("+3.1", "-0.5", "−2%") must equal a signed value. A sign flip is unverified.
// - An unsigned literal must equal the magnitude of a value: prose states direction in words ("1.2 below the SMA").
// - Indicator parameters ("SMA 20", "Bollinger(20, 2)", "k=2", "14-period RSI") are checked against the parameters of
//   the indicators this turn actually used, per indicator kind; they never verify a price or an RSI reading.
// - Scaled forms ("1.5M", "2k", "2.5bn", "1.5MM") must equal a value after scaling; multipliers ("3x"), percent words
//   ("0.5pct") and basis points use the bare number. Rounded forms therefore stay unverified, which is the honest
//   outcome. A number glued to any other suffix ("1.5m", "20bars", "3f2a") is read whole and always unverified: it is
//   never cut down to its leading digits. So is a dotted run that is not a date ("1.2.3", "98.03.5").
// - Dates (including dotted ones, "12.12.2026"), clock times, ISO timestamps, interval names ("1min", "4h"),
//   ordinals, list markers and identifiers are not quantities and are not counted.
//
// Every pattern here runs on model output, so each is linear in the text length (no nested or adjacent unbounded
// quantifiers over the same characters), and applyNumberFirewall reads at most MAX_FIREWALL_CHARS of an answer.
import type { AgentFact } from '@trace/contracts';
import { D, type Dec } from '@trace/engine';

const FACT_TOKEN = /\{\{\s*fact\s*:\s*([A-Za-z0-9_.:-]{1,64})\s*\}\}/g;
/** Hard bound on the answer text whose numbers the firewall reads, whatever the caller's display limit is. */
export const MAX_FIREWALL_CHARS = 20_000;
/** Raw answer characters scanned for {{fact:…}} tokens at most (tokens shrink or grow when substituted). */
const MAX_RAW_CHARS = 100_000;

// Spans that contain digits but are not quantities. They are blanked (same length) before literals are extracted.
const ISO_DATETIME = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g;
const SLASH_DATE = /\b\d{1,4}\/\d{1,2}\/\d{1,4}\b/g;
/** Dotted dates with a four-digit year: "12.12.2026", "1.2.2026", "2026.12.13". Other dotted runs are opaque. */
const DAY_OR_MONTH = '(?:0?[1-9]|[12]\\d|3[01])';
const DOTTED_DATE = new RegExp(`(?<![\\w.])(?:${DAY_OR_MONTH}\\.${DAY_OR_MONTH}\\.(?:19|20)\\d{2}|(?:19|20)\\d{2}\\.${DAY_OR_MONTH}\\.${DAY_OR_MONTH})(?!\\w|\\.\\d)`, 'g');
const CLOCK_TIME = /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b(?:\s?(?:am|pm|AM|PM)\b)?/g;
const CLOCK_HOUR = /(?<![\w.])\d{1,2}\s?(?:am|pm|AM|PM)\b/g;
const MONTHS = '(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\\b\\.?';
const DAY = '\\d{1,2}(?:st|nd|rd|th)?(?!\\d)';
const PROSE_DATE = new RegExp(`\\b(?:${MONTHS}\\s+\\d{4}\\b|${MONTHS}\\s+${DAY}(?:,?\\s+\\d{4}\\b)?|${DAY}\\s+${MONTHS}(?:,?\\s+\\d{4}\\b)?)`, 'g');
/** "in 2026", "since 2019": the year only (a close "of 2026" stays a quantity). */
const YEAR_CONTEXT = /\b(?:in|since|during|until|through|year|early|late|mid)\s+((?:19|20)\d{2})(?![.,]?\d)/gi;
const QUARTER = /\bQ[1-4]\s+(?:19|20)\d{2}\b/g;
/**
 * Interval and duration names glued to a whole number: 1min, 5m, 4h, 4H, 1D, 1day, 2w, 10y. Not quantities in prose.
 * A fraction is never an interval ("1.5m" is read as a literal with an unknown suffix, so it is counted, unverified).
 */
const INTERVAL = /(?<![\w.])\d+(?:min|mins|h|hr|hrs|d|day|days|w|wk|week|weeks|mo|month|months|m|s|sec|secs|ms|y|yr|yrs|H|D|W|Y)\b/g;
const ORDINAL = /(?<![\w.])\d+(?:st|nd|rd|th)\b/g;
/** "50MA", "20SMA", "200DMA": an indicator name, like the glued "SMA20". */
const GLUED_INDICATOR = /(?<![\w.])\d{1,4}(?:SMA|EMA|DMA|MA|RSI)\b/gi;
const LIST_MARKER = /^([ \t]*)\d{1,3}[.)](?=\s)/gm;

// Currency codes glued to a number ("USD120.5", "120.5USD") are separated so the number is still checked.
const CURRENCY = '(?:USDT|USDC|USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|CNY|HKD|SGD|AED|SAR|INR|BTC|ETH)';
const CURRENCY_PREFIX = new RegExp(`\\b${CURRENCY}(?=[-−+]?\\.?\\d)`, 'g');
const CURRENCY_SUFFIX = new RegExp(`(?<=\\d)${CURRENCY}\\b`, 'g');

// Indicator parameters. Names map to a parameter kind; "MA" alone may be either moving average.
const IND_NAME = 'SMA|EMA|RSI|MA|BB|Bollinger(?:\\s+bands?)?|(?:simple\\s+|exponential\\s+)?moving\\s+average';
/** "SMA 20", "SMA(20)", "RSI-14", "Bollinger(20, 2)", "BB (20, k=2.5)". Glued forms (SMA20) are identifiers. */
const PARAM_AFTER = new RegExp(`\\b(${IND_NAME})(?:\\s*\\(\\s*|\\s*-\\s*|\\s+)(\\d{1,4})(?:\\s*,\\s*(?:k\\s*=\\s*)?(\\d{1,2}(?:\\.\\d+)?))?(?![\\w%]|[.,]\\d)`, 'dgi');
/** "20-period SMA", "50 EMA", "14-bar RSI", "20-day moving average". */
const PARAM_BEFORE = new RegExp(`(?<![\\w.])(\\d{1,4})(?:\\s*-\\s*|\\s+)(?:(?:period|bar|day|session|candle)s?(?:\\s*-\\s*|\\s+))?(${IND_NAME})\\b`, 'dgi');
/**
 * Bollinger width: "k=2", "k of 2.5", "multiplier 2", "2 standard deviations", "2σ". The optional connector owns its
 * own trailing whitespace, so a long run of spaces after "k" is scanned once (not once per split point).
 */
const PARAM_K =
  /\b(?:k|multiplier)\s*(?:(?:=|of|is|:)\s*)?(\d{1,2}(?:\.\d+)?)(?![\w%]|\.\d)|(?<![\w.])(\d{1,2}(?:\.\d+)?)\s*(?:standard\s+deviations?|std\.?\s*devs?\.?|σ|sigma)/dgi;
/**
 * Not a start inside a thousands-separated number ("1,234": no match may start at "234"). Without this a pattern that
 * fails after a long "1,000,000,…" run would rescan the rest of the run from every group.
 */
const NOT_IN_GROUP = '(?!(?<=\\d,)\\d{3}(?!\\d))';
/** Window lengths: "20-bar", "300 bars", "14 periods", "5 days"; and "a period of 20", "lookback is 50". */
const LENGTH = new RegExp(
  `(?<![\\w.])${NOT_IN_GROUP}(\\d{1,3}(?:,\\d{3})+|\\d{1,5})(?:\\s*-\\s*|\\s+)(?:bars?|periods?|days?|candles?|sessions?|intervals?|weeks?|hours?|minutes?|months?)\\b`,
  'dgi',
);
const WINDOW_WORD = /\b(?:period|lookback|window|length)\s*(?:(?:of|is|was|=|:)\s*)?(\d{1,4})(?![\w%]|\.\d)/dgi;

/**
 * A numeric literal: optional sign (only when not glued to a preceding word, so "100-200" is two positives), digits
 * with optional thousands separators and fraction (or a bare fraction like ".5"), then any glued suffix. The number is
 * never shortened to make a match: it may not stop before a digit or a decimal point followed by a digit, and every
 * glued suffix ("%", "M", "MM", "bn", "pct", "m", "bars", an exponent "e-3", …) is captured whole and classified by
 * suffixScale (an exponent has no listed scale, so "1.5e-3" is one opaque literal, not "1.5e" and a separate 3). Digits
 * inside identifiers such as evd_3f2a, b1734000000 or SMA20 are skipped by the lookbehind.
 */
const LITERAL = /(?<![\w.])([-−+]?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?!\.?\d)([eE][-−+]?\d+|[%×]?[A-Za-z_]\w*|[%×])?/g;
/**
 * A run of three or more dot-separated digit groups that is not a date ("1.2.3", "98.03.5", "10.0.0.1"): no single
 * number can be read from it, so it is one opaque literal (counted, never verified) rather than silently skipped.
 */
const DOTTED_RUN = new RegExp(`(?<![\\w.])([-−+]?)${NOT_IN_GROUP}((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+){2,})([%×]?[A-Za-z_]\\w*|[%×])?`, 'g');
/** Suffixes whose spelling is case-sensitive (m/M, b/B differ). null: the bare number is compared. */
const SUFFIX_EXACT = new Map<string, string | null>([
  ['', null],
  ['%', null],
  ['x', null],
  ['X', null],
  ['×', null],
  ['k', '1e3'],
  ['K', '1e3'],
  ['M', '1e6'],
  ['MM', '1e6'],
  ['B', '1e9'],
  ['T', '1e12'],
]);
/** Suffixes read in any case. */
const SUFFIX_FOLDED = new Map<string, string | null>([
  ['pct', null],
  ['pt', null],
  ['pts', null],
  ['pip', null],
  ['pips', null],
  ['bps', null],
  ['bp', null],
  ['pp', null],
  ['mn', '1e6'],
  ['mln', '1e6'],
  ['mil', '1e6'],
  ['bn', '1e9'],
  ['bln', '1e9'],
  ['tn', '1e12'],
  ['trn', '1e12'],
]);
/** The scale a suffix applies (null: none), or undefined for a suffix with no known meaning. */
function suffixScale(suffix: string): string | null | undefined {
  if (SUFFIX_EXACT.has(suffix)) return SUFFIX_EXACT.get(suffix);
  const folded = suffix.toLowerCase();
  return SUFFIX_FOLDED.has(folded) ? SUFFIX_FOLDED.get(folded) : undefined;
}
const LOOSE_NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
const ID_KEY = /(^id$|Id$|Ids$|Hash$|Key$|^dataRevision$|^engineVersion$|^requestId$)/;
const PLAIN_DECIMAL = /^-?\d+(?:\.\d+)?$/;
/** Free-text fields in tool results that describe numbers rather than state them. */
const DESCRIPTION_KEY = /^(label|unit)$/;

export type ParamKind = 'sma' | 'ema' | 'rsi' | 'bb' | 'bbk';
type ParamRef = ParamKind | 'ma';

export interface NumericLiteral {
  raw: string;
  /** Normalized absolute value of the compared number (decimal.js string). */
  magnitude: string;
  /** Normalized signed value; an unsigned literal reads as positive. */
  value: string;
  /** The literal carried a sign ("+", "-", "−"): it must then match the signed value. */
  explicitSign: boolean;
  /**
   * "opaque": a number glued to a suffix with no known meaning ("1.5m", "20bars", "1.5e-3") or a dotted run that is
   * not a date ("1.2.3"); it is counted and never verifies.
   */
  kind: 'value' | 'length' | 'param' | 'opaque';
  /** For kind "param": which indicator parameter it names. */
  param?: ParamRef;
}

function normalize(d: Dec): string {
  return d.isZero() ? '0' : d.toString();
}

function parseNumber(digits: string): Dec | null {
  try {
    const d = new D(digits.replace(/,/g, ''));
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

function magnitudeOf(digits: string): string | null {
  const d = parseNumber(digits);
  return d ? normalize(d.abs()) : null;
}

/** Blanks every [from, to) range in one pass (ranges may overlap), keeping the text length. */
function blankRanges(text: string, ranges: Array<[number, number]>): string {
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let pos = 0;
  for (const [from, to] of ranges) {
    const start = Math.max(from, pos);
    if (to <= start) continue;
    parts.push(text.slice(pos, start), ' '.repeat(to - start));
    pos = to;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

function blankNonQuantities(text: string): string {
  const blank = (m: string) => ' '.repeat(m.length);
  return text
    .replace(ISO_DATETIME, blank)
    .replace(SLASH_DATE, blank)
    .replace(DOTTED_DATE, blank)
    .replace(PROSE_DATE, blank)
    .replace(CLOCK_TIME, blank)
    .replace(CLOCK_HOUR, blank)
    .replace(YEAR_CONTEXT, (m: string, year: string) => m.slice(0, m.length - year.length) + blank(year))
    .replace(QUARTER, blank)
    .replace(INTERVAL, blank)
    .replace(ORDINAL, blank)
    .replace(GLUED_INDICATOR, blank)
    .replace(CURRENCY_PREFIX, blank)
    .replace(CURRENCY_SUFFIX, blank)
    .replace(LIST_MARKER, (m: string, indent: string) => indent + ' '.repeat(m.length - indent.length));
}

function paramOf(name: string): ParamRef {
  const n = name.toLowerCase().replace(/\s+/g, ' ');
  if (n === 'sma' || n.startsWith('simple')) return 'sma';
  if (n === 'ema' || n.startsWith('exponential')) return 'ema';
  if (n === 'rsi') return 'rsi';
  if (n === 'bb' || n.startsWith('bollinger')) return 'bb';
  return 'ma';
}

function literal(raw: string, digits: string, kind: NumericLiteral['kind'], param?: ParamRef): NumericLiteral | null {
  const d = parseNumber(digits);
  if (!d) return null;
  return { raw, magnitude: normalize(d.abs()), value: normalize(d), explicitSign: false, kind, ...(param ? { param } : {}) };
}

/** Numeric literals in prose, as a reader would see them (dates, clock times, list markers and ids excluded). */
export function extractLiterals(text: string): NumericLiteral[] {
  let t = blankNonQuantities(text);
  const found: Array<{ at: number; lit: NumericLiteral }> = [];
  const keep = (at: number, lit: NumericLiteral | null) => {
    if (lit) found.push({ at, lit });
  };

  // Indicator parameters first, so their digits are not read again as values. Each phase reads the text as the
  // previous phase left it and blanks all of its spans at once.
  for (const re of [PARAM_AFTER, PARAM_BEFORE]) {
    const spans: Array<[number, number]> = [];
    for (const m of t.matchAll(re)) {
      const idx = m.indices!;
      const after = re === PARAM_AFTER;
      const kind = paramOf(after ? m[1]! : m[2]!);
      const period = after ? 2 : 1;
      keep(idx[period]![0], literal(m[period]!, m[period]!, 'param', kind));
      spans.push([idx[period]![0], idx[period]![1]]);
      // ", <number>" after the period is the multiplier only for Bollinger ("Bollinger(20, 2)"). After "SMA 20," it is
      // the next value in the sentence ("SMA 20, 98.032") and stays in the text to be checked as one.
      if (after && m[3] !== undefined && kind === 'bb') {
        keep(idx[3]![0], literal(m[3], m[3], 'param', 'bbk'));
        spans.push([idx[3]![0], idx[3]![1]]);
      }
    }
    t = blankRanges(t, spans);
  }
  {
    const spans: Array<[number, number]> = [];
    for (const m of t.matchAll(PARAM_K)) {
      const g = m[1] !== undefined ? 1 : 2;
      const [from, to] = m.indices![g]!;
      keep(from, literal(m[g]!, m[g]!, 'param', 'bbk'));
      spans.push([from, to]);
    }
    t = blankRanges(t, spans);
  }
  {
    const spans: Array<[number, number]> = [];
    const starts = new Set<number>();
    for (const m of [...t.matchAll(LENGTH), ...t.matchAll(WINDOW_WORD)]) {
      const [from, to] = m.indices![1]!;
      if (starts.has(from)) continue; // already read by the other pattern
      starts.add(from);
      keep(from, literal(m[1]!, m[1]!, 'length'));
      spans.push([from, to]);
    }
    t = blankRanges(t, spans);
  }
  {
    // Dotted runs that are not dates ("1.2.3"): LITERAL never reads a number out of them, so each is counted whole.
    const spans: Array<[number, number]> = [];
    for (const m of t.matchAll(DOTTED_RUN)) {
      const at = m.index ?? 0;
      const sign = m[1]!;
      const raw = `${sign}${m[2]}${m[3] ?? ''}`;
      found.push({ at, lit: { raw, magnitude: m[2]!, value: `${sign}${m[2]}`, explicitSign: sign !== '', kind: 'opaque' } });
      spans.push([at, at + m[0].length]);
    }
    t = blankRanges(t, spans);
  }

  for (const m of t.matchAll(LITERAL)) {
    const sign = m[1]!;
    const suffix = m[3] ?? '';
    let d = parseNumber(m[2]!);
    if (!d) continue;
    const scale = suffixScale(suffix);
    if (scale) d = d.times(scale);
    if (sign === '-' || sign === '−') d = d.negated();
    found.push({
      at: m.index ?? 0,
      lit: { raw: `${sign}${m[2]}${suffix}`, magnitude: normalize(d.abs()), value: normalize(d), explicitSign: sign !== '', kind: scale === undefined ? 'opaque' : 'value' },
    });
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.lit);
}

/** The set of numbers an answer may quote, with the sign and parameter rules described at the top of this file. */
export class ReferenceNumbers {
  /** Exact signed values: engine facts and numbers in tool results. */
  private readonly signed = new Set<string>();
  /** Absolute values of everything known. */
  private readonly magnitudes = new Set<string>();
  /** Magnitudes from text whose sign is not stated by the service (the person's message). */
  private readonly loose = new Set<string>();
  private readonly params = new Map<ParamKind, Set<string>>();
  /** Every indicator period and rule window (k excluded): what "20-bar" may refer to. */
  private readonly periods = new Set<string>();

  add(value: string | number): void {
    const d = parseNumber(String(value));
    if (!d) return;
    this.signed.add(normalize(d));
    this.magnitudes.add(normalize(d.abs()));
  }

  /** A number whose sign the source does not state (a distance written after "above"/"below"): magnitude only. */
  private addMagnitude(magnitude: string): void {
    this.magnitudes.add(magnitude);
  }

  /** A structural parameter of something this turn computed (an indicator period, a Bollinger k, a rule window). */
  addParam(kind: ParamKind | null, value: string | number): void {
    const m = magnitudeOf(String(value));
    if (m === null) return;
    if (kind) {
      let set = this.params.get(kind);
      if (!set) this.params.set(kind, (set = new Set()));
      set.add(m);
    }
    if (kind !== 'bbk') this.periods.add(m);
  }

  /** Numbers in free text a person wrote (digits glued to words, like SMA20, count too); their sign is unknown. */
  addLoose(text: string): void {
    for (const m of text.matchAll(LOOSE_NUMBER)) {
      const mag = magnitudeOf(m[0]);
      if (mag === null) continue;
      this.loose.add(mag);
      this.magnitudes.add(mag);
    }
  }

  /**
   * Every number in a tool result, skipping identifier fields (ids, hashes, revisions) and descriptions (labels).
   * - Structural fields (an indicator period, a rule window) are parameters only: "smaPeriod: 20" lets "SMA 20" or
   *   "20 bars" verify, never "the SMA is 20".
   * - Numbers inside service prose (summaries, notes, rule descriptions) are added by magnitude unless the prose
   *   writes a sign: the engine states a distance as "below … by 1.09", so "+1.09" must not verify from it. A window
   *   written in prose ("20-bar return", "7 bars ago") is a length, not a value.
   */
  addJson(value: unknown, key = ''): void {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return;
      if (!this.addParamByKey(key, value)) this.add(value);
    } else if (typeof value === 'string') {
      if (ID_KEY.test(key) || DESCRIPTION_KEY.test(key)) return;
      if (PLAIN_DECIMAL.test(value)) {
        if (!this.addParamByKey(key, value)) this.add(value);
        return;
      }
      for (const lit of extractLiterals(value)) {
        if (lit.kind === 'param') {
          if (lit.param === 'ma') {
            this.addParam('sma', lit.magnitude);
            this.addParam('ema', lit.magnitude);
          } else this.addParam(lit.param!, lit.magnitude);
        } else if (lit.kind === 'length') this.addParam(null, lit.magnitude);
        else if (lit.kind === 'value') {
          if (lit.explicitSign) this.add(lit.value);
          else this.addMagnitude(lit.magnitude);
        }
        // 'opaque' literals have no known meaning and add nothing.
      }
    } else if (Array.isArray(value)) {
      for (const v of value) this.addJson(v, key);
    } else if (value && typeof value === 'object') {
      // An engine operand ({ name: "thresholdPct", value: "2.5", unit: "%" }) is read as if its value were keyed by
      // its name, so the same field rules apply to it as to { thresholdPct: "2.5" }.
      const name: unknown = (value as { name?: unknown }).name;
      const operand = typeof name === 'string' && 'value' in value ? name : null;
      for (const [k, v] of Object.entries(value)) this.addJson(v, operand !== null && k === 'value' ? operand : k);
    }
  }

  /**
   * Records a field with its own meaning: a structural parameter, or a threshold that is a magnitude by contract.
   * Returns false for any other key (the value is then a signed number).
   */
  private addParamByKey(key: string, value: string | number): boolean {
    if (key === 'period' || key === 'smaPeriod') this.addParam('sma', value);
    else if (key === 'rsiPeriod') this.addParam('rsi', value);
    else if (key === 'lookback' || key === 'intervals') this.addParam(null, value);
    else if (key === 'thresholdPct') {
      // A nonnegative magnitude: a downward return rule means R < -threshold, so "+2.5" must not verify from it. The
      // signed form enters through the rule text, which writes the sign ("above +2.5%" / "below -2.5%").
      const m = magnitudeOf(String(value));
      if (m !== null) this.addMagnitude(m);
    } else return false;
    return true;
  }

  /** Whether a magnitude is known at all (any source, any sign). */
  has(magnitude: string): boolean {
    return this.magnitudes.has(magnitude);
  }

  verifies(lit: NumericLiteral): boolean {
    if (lit.kind === 'opaque') return false;
    if (this.loose.has(lit.magnitude)) return true;
    if (lit.kind === 'param') {
      const kinds: ParamKind[] = lit.param === 'ma' ? ['sma', 'ema'] : [lit.param ?? 'sma'];
      return kinds.some((k) => this.params.get(k)?.has(lit.magnitude) ?? false);
    }
    if (lit.kind === 'length') return this.periods.has(lit.magnitude) || this.magnitudes.has(lit.magnitude);
    return lit.explicitSign ? this.signed.has(lit.value) : this.magnitudes.has(lit.magnitude);
  }
}

export interface FirewallInput {
  answer: string;
  ledger: readonly AgentFact[];
  references: ReferenceNumbers;
  /** Extra names for ledger ids, e.g. sma20 -> sma when the chart SMA period is 20. */
  aliases?: Readonly<Record<string, string>>;
  /**
   * Longest answer to return (after fact substitution). A longer answer is cut at a word boundary and ends with "…";
   * numbers are counted only in the text that is returned. Never more than MAX_FIREWALL_CHARS.
   */
  maxChars?: number;
}

export interface FirewallResult {
  answer: string;
  facts: AgentFact[];
  numberCheck: { verified: number; total: number; unverified: string[] };
}

/**
 * Resolves a token id to exactly one ledger fact: exact id, then an alias, then a case-insensitive match. An id that
 * names two facts (or two candidates) resolves to nothing, so a value is never picked arbitrarily.
 */
function resolver(ledger: readonly AgentFact[], aliases: Readonly<Record<string, string>>): (id: string) => AgentFact | null {
  const exact = new Map<string, AgentFact | null>();
  for (const f of ledger) exact.set(f.id, exact.has(f.id) ? null : f);
  const folded = new Map<string, AgentFact | null>();
  const fold = (name: string, f: AgentFact | null) => {
    const k = name.toLowerCase();
    const prev = folded.get(k);
    folded.set(k, prev === undefined || prev === f ? f : null);
  };
  for (const [id, f] of exact) fold(id, f);
  for (const [alias, target] of Object.entries(aliases)) if (!exact.has(alias)) fold(alias, exact.get(target) ?? null);
  return (id) => {
    if (exact.has(id)) return exact.get(id)!;
    const target = Object.hasOwn(aliases, id) ? aliases[id]! : null;
    if (target !== null && exact.has(target)) return exact.get(target)!;
    return folded.get(id.toLowerCase()) ?? null;
  };
}

/** Characters of an ASCII word or number (letters, digits, separators, signs, glued unit marks). */
const WORD_CHAR = /[A-Za-z0-9_.,%×+−:/-]/;

/** Where the run of characters matching `re` that ends at `end` starts (a backward scan: linear, no regex backtracking). */
function runStart(s: string, end: number, re: RegExp): number {
  let i = end;
  while (i > 0 && re.test(s[i - 1]!)) i -= 1;
  return i;
}

/**
 * At most `room` characters of `text`, ending at a word boundary so no number or word is shown half cut. Text with
 * no usable word boundary (Chinese or Japanese prose, a long URL) is cut hard instead, at a code-point boundary and
 * never inside a number, so a long answer without spaces is shortened rather than lost. Only a single number longer
 * than the room leaves nothing to show.
 */
function cutAtWord(text: string, room: number): string {
  if (room <= 0) return '';
  if (text.length <= room) return text;
  let end = room;
  // Never split a surrogate pair (an emoji or a rare CJK character).
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  const piece = text.slice(0, end);
  if (/\s/.test(text[end]!)) return piece.trimEnd();
  const lastSpace = piece.search(/\s\S*$/);
  // A word boundary in the second half of the room: cut there (the usual case for space-separated prose).
  if (lastSpace > end / 2) return piece.slice(0, lastSpace).trimEnd();
  // Hard cut. Inside an ASCII word or number, that word is dropped; if the whole piece is that one ASCII run (nothing
  // else would be left), only a trailing number and the letters glued to it are dropped.
  let keep = end;
  if (WORD_CHAR.test(text[end]!)) {
    keep = runStart(piece, end, WORD_CHAR);
    if (keep === 0) {
      const letters = runStart(piece, end, /[A-Za-z_%×]/);
      const digits = runStart(piece, letters, /[0-9.,]/);
      keep = /[0-9]/.test(piece.slice(digits, letters)) ? runStart(piece, digits, /[-−+]/) : end;
    }
  }
  return piece.slice(0, keep).trimEnd();
}

interface Part {
  /** What the reader sees: plain text, a ledger value, or a canonical placeholder for an unknown token. */
  text: string;
  /** The token id for a {{fact:…}} part; null for plain text. */
  token: string | null;
  fact: AgentFact | null;
}

export function applyNumberFirewall({ answer, ledger, references, aliases = {}, maxChars = MAX_FIREWALL_CHARS }: FirewallInput): FirewallResult {
  const resolve = resolver(ledger, aliases);
  const limit = Math.max(1, Math.min(maxChars, MAX_FIREWALL_CHARS));
  // Bounded input for the token scan (itself linear). Numbers are only ever read from the `limit` characters shown.
  const raw = answer.length > MAX_RAW_CHARS ? answer.slice(0, MAX_RAW_CHARS) : answer;

  // A token that resolves to nothing stays in the text as a canonical {{fact:<id>}} placeholder, which the UI renders
  // as "(value unavailable)": the sentence keeps a visible gap instead of silently losing its number.
  const parts: Part[] = [];
  let pos = 0;
  for (const m of raw.matchAll(FACT_TOKEN)) {
    if (m.index > pos) parts.push({ text: raw.slice(pos, m.index), token: null, fact: null });
    const fact = resolve(m[1]!);
    parts.push({ text: fact?.value ?? `{{fact:${m[1]}}}`, token: m[1]!, fact });
    pos = m.index + m[0].length;
  }
  if (pos < raw.length) parts.push({ text: raw.slice(pos), token: null, fact: null });
  // Leading and trailing whitespace is not part of the answer (and must not use up the length budget).
  while (parts.length && parts[0]!.token === null && parts[0]!.text.trim() === '') parts.shift();
  if (parts[0]?.token === null) parts[0] = { ...parts[0], text: parts[0].text.trimStart() };

  // Keep what fits: whole tokens only, plain text cut at a word boundary, room left for the ellipsis.
  let kept = parts;
  let cut = false;
  if (parts.reduce((n, p) => n + p.text.length, 0) > limit) {
    cut = true;
    kept = [];
    let room = limit - 1;
    for (const p of parts) {
      if (p.text.length <= room) {
        kept.push(p);
        room -= p.text.length;
        continue;
      }
      if (p.token === null) {
        const piece = cutAtWord(p.text, room);
        if (piece) kept.push({ ...p, text: piece });
      }
      break;
    }
  }

  const cited = new Map<string, AgentFact>();
  const unverified = new Set<string>();
  let total = 0;
  let verified = 0;
  for (const p of kept) {
    if (p.token === null) continue;
    total += 1;
    if (p.fact) {
      verified += 1;
      cited.set(p.fact.id, p.fact);
    } else unverified.add(`{{fact:${p.token}}}`);
  }
  // Literals are checked in the text without tokens, so substituted ledger values are not double counted.
  for (const lit of extractLiterals(kept.map((p) => (p.token === null ? p.text : ' ')).join(''))) {
    total += 1;
    if (references.verifies(lit)) verified += 1;
    else unverified.add(lit.raw);
  }

  const out = kept.map((p) => p.text).join('').trim();
  return {
    answer: cut && out ? `${out}…` : out,
    facts: [...cited.values()],
    numberCheck: { verified, total, unverified: [...unverified].slice(0, 50) },
  };
}
