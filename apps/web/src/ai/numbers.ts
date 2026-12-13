// Finds the numbers and evidence ids in answer text and links them to engine facts.
// Matching is decimal equality (decimal.js through the engine), never float comparison or string prefixing.
import type { AgentFact } from '@trace/contracts';
import { D, parseDecimal, type Dec } from '@trace/engine';

export type Token =
  | { t: 'text'; v: string }
  /**
   * A numeric literal: `v` is its sign and digits as written, `suffix` whatever is glued after them ('%', 'k', 'M',
   * 'x', 'bn', …, or ''). `fact` is set when it equals an engine fact, `unverified` when the server flagged it.
   */
  | { t: 'num'; v: string; suffix: string; fact: AgentFact | null; unverified: boolean }
  /** A {{fact:id}} placeholder the server left unresolved; resolved here when the fact is known. */
  | { t: 'fact'; fact: AgentFact }
  | { t: 'missing'; id: string }
  | { t: 'evd'; id: string };

/**
 * exact: model answers, where the service substituted fact values verbatim (only decimal-equal numbers link).
 * display: the engine's own text summary, which rounds for reading (a number with k decimals links to a fact that
 * rounds to it, i.e. lies within half a unit of its last digit). Integers always need exact equality. The summary
 * also writes some signed facts as a magnitude after a direction word ("below SMA20 … by 6.67"), so an unsigned
 * number there also links to a fact whose magnitude it equals or rounds to; a fact with that signed value wins.
 */
export type MatchMode = 'exact' | 'display';

export interface Matcher {
  byId(id: string): AgentFact | null;
  /** The fact a literal (sign, digits and glued suffix, e.g. "-0.5", "1.5M", "3x") stands for, if any. */
  factFor(literal: string): AgentFact | null;
  isUnverified(literal: string): boolean;
}

// The literal forms follow the server's number firewall (apps/api/src/ai/numberFirewall.ts, LITERAL and its suffix
// tables), so every literal the server counts and flags can be found and underlined here: an optional sign, digits
// with optional thousands separators and fraction or a bare fraction (".5"), never cut short before a digit, then any
// glued suffix. A currency code glued to either side ("USD120.5", "120.5USD") is not part of the number.
const CURRENCY = '(?:USDT|USDC|USD|EUR|GBP|JPY|CHF|CAD|AUD|NZD|CNY|HKD|SGD|AED|SAR|INR|BTC|ETH)';
const DIGITS = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+';
// The suffix ends in an empty alternative rather than a `?`: a quantified group may not match the empty string, so the
// currency lookahead would be skipped and "USD" read as a suffix.
const NUMBER = `(?:(?<![\\w.])|(?<=\\b${CURRENCY}))([-−+]?)(${DIGITS})(?!\\.?\\d)(?:(?=${CURRENCY}\\b)|([%×]?[A-Za-z_]\\w*|[%×])|)`;
/** Dates and clock times hold digits that are not quantities (the server does not count them either). */
const NOT_A_QUANTITY = [
  '\\b\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?',
  '\\b\\d{1,4}\\/\\d{1,2}\\/\\d{1,4}\\b',
  '\\b\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?\\b',
].join('|');

// 1: {{fact:id}}  2: evidence id (optionally in brackets)  3: a date or time, kept as text  4-6: sign, digits and
// glued suffix of a number not glued to a word or a decimal point before it.
const TOKEN_RE = new RegExp(`\\{\\{\\s*fact:([A-Za-z0-9._:-]{1,128})\\s*\\}\\}|\\[?\\b(evd_[A-Za-z0-9]{4,64})\\b\\]?|(${NOT_A_QUANTITY})|${NUMBER}`, 'g');
const LITERAL = new RegExp(`^${NUMBER}$`);

/** Suffix -> scale, as the server reads them; null: the bare number is compared ("%", "x", basis points). */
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
/** The scale a suffix applies (null: none), or undefined for a suffix with no numeric meaning ("5m", "1st", "3f2a"). */
function suffixScale(suffix: string): string | null | undefined {
  if (SUFFIX_EXACT.has(suffix)) return SUFFIX_EXACT.get(suffix);
  const folded = suffix.toLowerCase();
  return SUFFIX_FOLDED.has(folded) ? SUFFIX_FOLDED.get(folded) : undefined;
}

interface Literal {
  /** Signed value after scaling; null when the suffix has no numeric meaning (such a literal never links to a fact). */
  value: Dec | null;
  /** Decimals as written, for display-mode rounding. */
  decimals: number;
  /** One unit of the suffix's scale (1 without a scale). */
  scale: Dec;
  /** Sign, value as written and suffix in one spelling, to compare with the server's flagged literals. */
  key: string;
  /** Written with a sign ("-", "−" or "+"). */
  signed: boolean;
}

function parseLiteral(text: string): Literal | null {
  const m = LITERAL.exec(text.trim());
  if (!m) return null;
  const sign = m[1] === '−' ? '-' : m[1]!;
  const digits = m[2]!.replace(/,/g, '');
  const suffix = m[3] ?? '';
  const magnitude = new D(digits);
  const known = suffixScale(suffix);
  const scale = new D(known ?? 1);
  const scaled = magnitude.times(scale);
  return {
    value: known === undefined ? null : sign === '-' ? scaled.negated() : scaled,
    decimals: digits.split('.')[1]?.length ?? 0,
    scale,
    key: `${sign}${magnitude.toString()}${suffix}`,
    signed: sign !== '',
  };
}

export function createMatcher(facts: readonly AgentFact[], unverified: readonly string[], mode: MatchMode): Matcher {
  const prepared = facts.flatMap((fact) => {
    const dec = parseDecimal(fact.value);
    return dec ? [{ fact, dec }] : [];
  });
  // The server lists an unresolved placeholder as "{{fact:id}}". It is shown as "(value unavailable)" and never read
  // as the digits in its id ("{{fact:rsi14}}" must not flag every 14). Every other entry is a literal as written.
  const flagged = new Set<string>();
  for (const u of unverified) {
    if (u.trimStart().startsWith('{{fact:')) continue;
    const lit = parseLiteral(u);
    if (lit) flagged.add(lit.key);
  }
  const ids = new Map(facts.map((f) => [f.id, f]));

  return {
    byId: (id) => ids.get(id) ?? null,
    factFor(literal) {
      const x = parseLiteral(literal);
      const value = x?.value;
      if (!x || !value) return null;
      const exact = prepared.find((p) => p.dec.eq(value));
      if (exact) return exact.fact;
      if (mode !== 'display') return null;
      // Only an unsigned number may stand for a magnitude; a written sign must match the fact's own sign.
      const magnitudes = x.signed ? [] : prepared.filter((p) => p.dec.isNegative()).map((p) => ({ fact: p.fact, dec: p.dec.abs() }));
      const exactMagnitude = magnitudes.find((p) => p.dec.eq(value));
      if (exactMagnitude) return exactMagnitude.fact;
      if (x.decimals === 0) return null;
      const tolerance = new D(5).times(new D(10).pow(-(x.decimals + 1))).times(x.scale);
      const nearest = (candidates: ReadonlyArray<{ fact: AgentFact; dec: Dec }>) => {
        let best: { fact: AgentFact; diff: Dec } | null = null;
        for (const p of candidates) {
          const diff = p.dec.minus(value).abs();
          if (diff.lte(tolerance) && (!best || diff.lt(best.diff))) best = { fact: p.fact, diff };
        }
        return best?.fact ?? null;
      };
      return nearest(prepared) ?? nearest(magnitudes);
    },
    isUnverified(literal) {
      const x = parseLiteral(literal);
      return !!x && flagged.has(x.key);
    },
  };
}

export function tokenize(text: string, m: Matcher): Token[] {
  const out: Token[] = [];
  let last = 0;
  const pushText = (v: string) => {
    const prev = out[out.length - 1];
    if (prev?.t === 'text') prev.v += v;
    else out.push({ t: 'text', v });
  };
  for (const match of text.matchAll(TOKEN_RE)) {
    const at = match.index ?? 0;
    if (at > last) pushText(text.slice(last, at));
    if (match[1] !== undefined) {
      const fact = m.byId(match[1]);
      out.push(fact ? { t: 'fact', fact } : { t: 'missing', id: match[1] });
    } else if (match[2] !== undefined) {
      out.push({ t: 'evd', id: match[2] });
    } else if (match[3] !== undefined) {
      pushText(match[3]);
    } else {
      const v = `${match[4]!}${match[5]!}`;
      const suffix = match[6] ?? '';
      const fact = m.factFor(v + suffix);
      out.push({ t: 'num', v, suffix, fact, unverified: !fact && m.isUnverified(v + suffix) });
    }
    last = at + match[0].length;
  }
  if (last < text.length) pushText(text.slice(last));
  return out;
}

/** Readable form of an exact decimal as written: keeps the integer part (and its separators), shortens long fractions. */
export function displayNumber(literal: string, maxDecimals = 6): { text: string; rounded: boolean } {
  const [int, frac = ''] = literal.split('.');
  if (frac.length <= maxDecimals) return { text: literal, rounded: false };
  return { text: `${int}.${frac.slice(0, maxDecimals)}…`, rounded: true };
}

export function unitSuffix(unit: string): string {
  if (!unit) return '';
  return unit === '%' ? '%' : ` ${unit}`;
}
