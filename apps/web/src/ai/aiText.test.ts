// Unit tests for the pure parts of the AI UI: markdown subset, number/evidence linking, history, payload parsing,
// error wording and agent links. Expected values are written by hand from the rules in each module.
import type { AgentFact, AgentTurnResponse, Snapshot } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { ApiFailure } from '../api.ts';
import { agentLinks } from './agentLinks.ts';
import { aiApi, normalizeTurn, parseDescription, parseUsage, problemOf, UnexpectedResponse } from './aiApi.ts';
import type { ChatItem } from './askStore.ts';
import { buildHistory } from './history.ts';
import { parseBlocks, parseInline } from './markdown.ts';
import { createMatcher, displayNumber, tokenize, type Token } from './numbers.ts';
import { pickServerModel, serverModelChoices } from './serverModels.ts';

const fact = (id: string, value: string, unit = 'USD', barIds = ['b1']): AgentFact => ({ id, label: id, value, unit, barIds });

const FACTS: AgentFact[] = [
  fact('lastClose', '101234.5600'),
  fact('sma', '101200.12'),
  fact('gap', '34.44'),
  fact('gapPct', '0.0340312', '%'),
  fact('neg', '-34.4400'),
];

const nums = (tokens: Token[]) => tokens.filter((t): t is Extract<Token, { t: 'num' }> => t.t === 'num');

describe('markdown subset', () => {
  it('splits paragraphs on blank lines and keeps soft line breaks', () => {
    const b = parseBlocks('First line\nsecond line\n\nNext paragraph');
    expect(b).toHaveLength(2);
    expect(b[0]).toEqual({ t: 'p', lines: [[{ t: 'text', v: 'First line' }], [{ t: 'text', v: 'second line' }]] });
  });

  it('parses bullets, numbered items, headings and continuation lines', () => {
    const b = parseBlocks('## Summary\n- one\n  more of one\n* two\n\n3. third\n4) fourth');
    expect(b.map((x) => x.t)).toEqual(['h', 'ul', 'ol']);
    const ul = b[1] as Extract<(typeof b)[number], { t: 'ul' }>;
    expect(ul.items).toHaveLength(2);
    expect(ul.items[0]).toEqual([{ t: 'text', v: 'one' }, { t: 'text', v: ' ' }, { t: 'text', v: 'more of one' }]);
    const ol = b[2] as Extract<(typeof b)[number], { t: 'ol' }>;
    expect(ol.start).toBe(3);
    expect(ol.items).toHaveLength(2);
  });

  it('does not read signed numbers or decimals as list markers', () => {
    expect(parseBlocks('-34.44 below the average').map((x) => x.t)).toEqual(['p']);
    expect(parseBlocks('1.5 is the gap').map((x) => x.t)).toEqual(['p']);
    expect(parseBlocks('**Bold** start').map((x) => x.t)).toEqual(['p']);
  });

  it('parses bold and code, and leaves markup as plain text', () => {
    expect(parseInline('a **b** `c` <script>x</script>')).toEqual([
      { t: 'text', v: 'a ' },
      { t: 'strong', v: 'b' },
      { t: 'text', v: ' ' },
      { t: 'code', v: 'c' },
      { t: 'text', v: ' <script>x</script>' },
    ]);
  });
});

describe('number and evidence linking', () => {
  it('links numbers that equal a fact exactly (trailing zeros and separators ignored)', () => {
    const m = createMatcher(FACTS, [], 'exact');
    const t = nums(tokenize('Last close 101,234.56 is above SMA20 101200.12 by 34.44 (0.034%).', m));
    expect(t.map((x) => [x.v, x.fact?.id ?? null])).toEqual([
      ['101,234.56', 'lastClose'],
      ['101200.12', 'sma'],
      ['34.44', 'gap'],
      ['0.034', null],
    ]);
  });

  it('matches negative values and keeps sentence punctuation outside the number', () => {
    const m = createMatcher(FACTS, [], 'exact');
    const t = tokenize('It sits -34.44 below.', m);
    expect(nums(t)[0]).toMatchObject({ v: '-34.44', fact: { id: 'neg' } });
    expect(t[t.length - 1]).toEqual({ t: 'text', v: ' below.' });
  });

  it('flags server-unverified numbers and only those', () => {
    // The server lists each literal as the answer wrote it: sign, digits and glued suffix ("0.034%").
    const m = createMatcher(FACTS, ['0.034%', '1,200'], 'exact');
    const t = nums(tokenize('Gap 0.034% and 1200 bars and 7 days', m));
    expect(t.map((x) => [x.v, x.suffix, x.unverified])).toEqual([
      ['0.034', '%', true],
      ['1200', '', true],
      ['7', '', false],
    ]);
  });

  it('ignores digits inside labels, times, dates and ids', () => {
    const m = createMatcher([fact('x', '20'), fact('y', '5')], ['20', '5', '14', '2026', '12', '13'], 'exact');
    const text = 'SMA20 at 14:05:12 UTC on 2026-12-13T14:05:00Z or 12/13/2026, bar_20, evd_20aa';
    expect(nums(tokenize(text, m))).toEqual([]);
    // A date stays one piece of plain text.
    expect(tokenize('On 2026-12-13 it closed', m)).toEqual([{ t: 'text', v: 'On 2026-12-13 it closed' }]);
  });

  it("reads the server's literal forms: bare fractions, glued currency codes, scales and multipliers", () => {
    const facts = [fact('half', '0.5'), fact('px', '120.5'), fact('vol', '1500000'), fact('ratio', '3'), fact('neg', '-0.25')];
    const m = createMatcher(facts, ['.5%', '2.5bn', '−0.25', '7x', '1.5m'], 'exact');
    const t = nums(tokenize('Up .5% to USD120.5 (120.5USD) on 1.5M volume, 3x the norm; 2.5bn, −0.25, 7x and a 1.5m move.', m));
    expect(t.map((x) => [x.v, x.suffix, x.fact?.id ?? null, x.unverified])).toEqual([
      ['.5', '%', 'half', false],
      ['120.5', '', 'px', false],
      ['120.5', '', 'px', false],
      ['1.5', 'M', 'vol', false],
      ['3', 'x', 'ratio', false],
      ['2.5', 'bn', null, true],
      ['−0.25', '', 'neg', false],
      ['7', 'x', null, true],
      // "1.5m" has no agreed numeric meaning (million? minutes?): it never links to a fact, but the server's flag shows.
      ['1.5', 'm', null, true],
    ]);
    // Scaled forms link only at their scaled value; a flagged literal flags only its own spelling.
    expect(m.factFor('1500k')?.id).toBe('vol');
    expect(m.factFor('1.5')).toBeNull();
    expect(m.isUnverified('2.5')).toBe(false);
    expect(m.isUnverified('+.5%')).toBe(false);
  });

  it('never reads an unresolved {{fact:id}} entry as the digits in its id', () => {
    const m = createMatcher([], ['{{fact:rsi14}}', '{{fact:bb20k2.5.upper}}'], 'exact');
    const t = tokenize('RSI 14 is {{fact:rsi14}} and the band k is 2.5.', m);
    expect(nums(t).map((x) => [x.v, x.unverified])).toEqual([
      ['14', false],
      ['2.5', false],
    ]);
    expect(t.filter((x) => x.t === 'missing')).toEqual([{ t: 'missing', id: 'rsi14' }]);
  });

  it('turns evidence ids (bracketed or bare) and {{fact}} placeholders into tokens', () => {
    const m = createMatcher(FACTS, [], 'exact');
    const t = tokenize('See [evd_0123abcd] and evd_ffff0000, gap {{fact:gap}}, odd {{fact:nope}}.', m);
    expect(t.filter((x) => x.t !== 'text')).toEqual([
      { t: 'evd', id: 'evd_0123abcd' },
      { t: 'evd', id: 'evd_ffff0000' },
      { t: 'fact', fact: FACTS[2] },
      { t: 'missing', id: 'nope' },
    ]);
  });

  it('in display mode links a rounded number within half a unit of its last digit, never integers by proximity', () => {
    const m = createMatcher([fact('gapPct', '0.0340312', '%'), fact('px', '19.6')], [], 'display');
    expect(m.factFor('0.034')?.id).toBe('gapPct');
    expect(m.factFor('0.035')).toBeNull();
    expect(m.factFor('20')).toBeNull();
    expect(m.factFor('19.6')?.id).toBe('px');
  });

  it('in display mode an unsigned number links to the magnitude of a signed fact ("below SMA20 … by 6.67 (0.5%)")', () => {
    // The engine summary writes the gap after a direction word as a magnitude; the facts stay signed.
    const facts = [fact('gap', '-6.6712'), fact('gapPct', '-0.50213', '%'), fact('bars', '-7'), fact('change', '6.6749'), fact('ahead', '6.6701')];
    const m = createMatcher(facts, [], 'display');
    const t = nums(tokenize('Last close is below SMA20 101200.12 by 6.67 (0.502%), 7 bars ago.', m));
    expect(t.map((x) => [x.v, x.fact?.id ?? null])).toEqual([
      ['101200.12', null],
      // Two positive facts and one negative one round to 6.67: a fact with the written (positive) sign wins.
      ['6.67', 'ahead'],
      ['0.502', 'gapPct'],
      ['7', 'bars'],
    ]);
    const only = createMatcher([fact('gap', '-6.6712'), fact('gapPct', '-0.50213', '%')], [], 'display');
    expect(only.factFor('6.67')?.id).toBe('gap');
    expect(only.factFor('6.6712')?.id).toBe('gap');
    // A written sign must match the fact's own sign; integers still need exact equality.
    expect(only.factFor('+6.67')).toBeNull();
    expect(only.factFor('-6.67')?.id).toBe('gap');
    expect(only.factFor('7')).toBeNull();
    // Model answers (exact mode) never link a magnitude: there the sign is the model's claim.
    expect(createMatcher([fact('gap', '-6.6712')], [], 'exact').factFor('6.6712')).toBeNull();
  });

  it('reads the pt/pts/pip/pips suffixes as bare numbers, like the server firewall', () => {
    const m = createMatcher([fact('move', '3'), fact('spread', '12')], ['5pts'], 'exact');
    const t = nums(tokenize('Up 3pts, spread 12pips, 1 pip, 3PT; then 5pts.', m));
    expect(t.map((x) => [x.v, x.suffix, x.fact?.id ?? null, x.unverified])).toEqual([
      ['3', 'pts', 'move', false],
      ['12', 'pips', 'spread', false],
      ['1', '', null, false],
      ['3', 'PT', 'move', false],
      ['5', 'pts', null, true],
    ]);
  });

  it('shortens long exact fractions for display only', () => {
    expect(displayNumber('101198.8123456789')).toEqual({ text: '101198.812345…', rounded: true });
    expect(displayNumber('1,234.5')).toEqual({ text: '1,234.5', rounded: false });
  });
});

describe('conversation history', () => {
  const snap = {} as Snapshot;
  const answer = (q: string, a: string): ChatItem => ({
    kind: 'answer',
    id: q,
    at: '',
    question: q,
    response: { answer: a } as AgentTurnResponse,
    snapshot: snap,
  });

  it('sends question/answer pairs only, oldest first', () => {
    const items: ChatItem[] = [
      { kind: 'question', id: 'q1', at: '', text: 'q1' },
      answer('q1', 'a1'),
      { kind: 'question', id: 'q2', at: '', text: 'q2' },
      { kind: 'problem', id: 'p', at: '', tone: 'error', code: 'X', text: 'failed', retry: 'q2', settings: false },
      answer('q3', '  '),
      answer('q4', 'a4'),
    ];
    expect(buildHistory(items)).toEqual([
      { role: 'user', text: 'q1' },
      { role: 'assistant', text: 'a1' },
      { role: 'user', text: 'q4' },
      { role: 'assistant', text: 'a4' },
    ]);
  });

  it('keeps the latest 24 items and clips each text to 4,000 characters', () => {
    const items = Array.from({ length: 14 }, (_, i) => answer(`q${i}`, i === 13 ? 'x'.repeat(5000) : `a${i}`));
    const h = buildHistory(items);
    expect(h).toHaveLength(24);
    expect(h[0]).toEqual({ role: 'user', text: 'q2' });
    expect(h[23]!.text).toHaveLength(4000);
  });

  it('tells the model what each answer drew, so later turns can refer to it', () => {
    const a = answer('circle it', 'Circled the spike.') as Extract<ChatItem, { kind: 'answer' }>;
    const withDrawing = { ...a, response: { ...a.response, drawings: [{ kind: 'circle' as const, barId: 'b7', price: null, tone: 'bear' as const, label: 'Spike' }] } };
    expect(buildHistory([withDrawing])[1]).toEqual({ role: 'assistant', text: 'Circled the spike.\n(drew: circle b7 bear "Spike")' });
  });
});

describe('payload parsing', () => {
  const f = fact('sma', '1.5');
  it('reads the describe summary with the ledger in any of its accepted places', () => {
    expect(parseDescription({ summary: 'S', facts: { ledger: [f, { id: 1 }] } })).toEqual({ summary: 'S', facts: [f] });
    expect(parseDescription({ summary: 'S', ledger: [f] })).toEqual({ summary: 'S', facts: [f] });
    expect(parseDescription({ summary: 'S', facts: [f] })).toEqual({ summary: 'S', facts: [f] });
    expect(parseDescription({ summary: 'S' })).toEqual({ summary: 'S', facts: [] });
    expect(parseDescription({ facts: [f] })).toBeNull();
  });

  it('reads credit usage: provider numbers first, else the server governor, else the unavailable reason', () => {
    expect(parseUsage({ status: 'ok', provider: { currentUsage: 3, planLimit: 8, dailyUsage: 120, planDailyLimit: 800 }, governor: null })).toEqual({
      kind: 'counts',
      source: 'twelve_data',
      minuteUsed: 3,
      minuteLimit: 8,
      dayUsed: 120,
      dayLimit: 800,
    });
    expect(parseUsage({ status: 'ok', provider: null, governor: { perMinute: { limit: 8, used: 2 }, perDay: { limit: null, used: 40 } } })).toEqual({
      kind: 'counts',
      source: 'trace',
      minuteUsed: 2,
      minuteLimit: 8,
      dayUsed: 40,
      dayLimit: null,
    });
    expect(parseUsage({ status: 'unavailable', reason: 'Twelve Data is not enabled on this server.', provider: null, governor: null })).toEqual({
      kind: 'unavailable',
      reason: 'Twelve Data is not enabled on this server.',
    });
    expect(parseUsage({ current_usage: '5', plan_limit: 55 })).toMatchObject({ kind: 'counts', source: 'twelve_data', minuteUsed: 5, minuteLimit: 55 });
    expect(parseUsage({ unrelated: true })).toBeNull();
  });

  it('normalizes agent turns: extension fields default to empty, never to invented values', () => {
    const t = normalizeTurn({ answer: 'Hi', toolTrace: [{ tool: 'readSnapshot', status: 'succeeded' }] });
    expect(t.facts).toEqual([]);
    expect(t.numberCheck).toEqual({ verified: 0, total: 0, unverified: [] });
    expect(t.toolTrace[0]!.evidenceIds).toEqual([]);
    expect(t.toolLatencyMs).toEqual([]);
    expect(t.provider).toBeUndefined();
    expect(t.needsOriginalView).toBe(false);
    expect(() => normalizeTurn({ status: 'answered' })).toThrow(UnexpectedResponse);
  });
});

describe('error wording', () => {
  const body = (code: string, message: string) => ({ requestId: 'r', error: { code, message, retryable: false } }) as ConstructorParameters<typeof ApiFailure>[1];

  it('treats a missing route or a non-JSON page as "not deployed"', () => {
    expect(problemOf(new ApiFailure(404, body('NOT_FOUND', 'Route not found.')), 'nd').code).toBe('NOT_DEPLOYED');
    expect(problemOf(new UnexpectedResponse('x'), 'nd')).toMatchObject({ code: 'NOT_DEPLOYED', message: 'nd' });
    expect(problemOf(new ApiFailure(404, body('NOT_FOUND', 'Snapshot not found.'))).message).toBe('Snapshot not found.');
  });

  it("uses the server's sentence for provider errors and fixed wording for the rest", () => {
    expect(problemOf(new ApiFailure(400, body('AI_KEY_REJECTED', 'The provider rejected this key'))).message).toBe('The provider rejected this key');
    expect(problemOf(new ApiFailure(403, body('OPERATION_FORBIDDEN', 'raw'))).message).toMatch(/not allowed/);
    expect(problemOf(new ApiFailure(0, null)).code).toBe('NETWORK');
    const abort = new Error('x');
    abort.name = 'AbortError';
    expect(problemOf(abort).code).toBe('ABORTED');
  });
});

describe('limits and caps', () => {
  const limited = (message: string, retryable: boolean, status = 429, code = 'RATE_LIMITED') =>
    new ApiFailure(status, { requestId: 'r', error: { code, message, retryable } } as ConstructorParameters<typeof ApiFailure>[1]);

  it("shows the server's sentence for every 429, and treats only retryable ones as worth retrying", () => {
    const busy = problemOf(limited('The engine is busy with other requests; retry in 3 s.', true));
    expect(busy).toMatchObject({ code: 'RATE_LIMITED', message: 'The engine is busy with other requests; retry in 3 s.', retryable: true });
    const cap = problemOf(limited('Snapshot limit reached for this session (200 stored). Earlier snapshots stay readable.', false));
    expect(cap).toMatchObject({ message: 'Snapshot limit reached for this session (200 stored). Earlier snapshots stay readable.', retryable: false });
    // A 429 without a body is a plain rate limit.
    expect(problemOf(new ApiFailure(429, null))).toMatchObject({ message: expect.stringMatching(/Wait a minute/), retryable: true });
  });

  it('shows the storage limit and budget refusals as the server words them, without a retry', () => {
    const storage = problemOf(limited('This server has reached its storage limit, so new snapshots are paused. Everything already saved stays readable.', false, 422, 'UNSUPPORTED_OPERATION'));
    expect(storage.message).toBe('This server has reached its storage limit, so new snapshots are paused. Everything already saved stays readable.');
    expect(storage.retryable).toBe(false);
  });

  it('marks network failures, 5xx and retryable 429s as transient, and caps as permanent', () => {
    expect(new ApiFailure(0, null).transient).toBe(true);
    expect(new ApiFailure(503, null).transient).toBe(true);
    expect(limited('busy', true).transient).toBe(true);
    expect(limited('cap', false).transient).toBe(false);
    expect(new ApiFailure(422, null).transient).toBe(false);
  });
});

describe('credit usage in Settings → Data', () => {
  it("asks the server for Twelve Data's own figures (provider=1)", async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (path: string) => {
      seen.push(path);
      return new Response(JSON.stringify({ status: 'ok', provider: { currentUsage: 1, planLimit: 8, dailyUsage: 12, planDailyLimit: 800 }, governor: null }), { status: 200 });
    }) as typeof fetch;
    try {
      expect(await aiApi.usage()).toMatchObject({ kind: 'counts', source: 'twelve_data', dayUsed: 12 });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen).toEqual(['/api/v1/market/usage?provider=1']);
  });
});

describe('models for the server key', () => {
  const listed = [
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', recommended: true },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', recommended: false },
  ];

  it("offers only the server's list plus the operator's default", () => {
    expect(serverModelChoices(listed, 'gemini-2.5-pro').map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    expect(serverModelChoices(listed, 'gemini-operator').map((m) => m.id)).toEqual(['gemini-operator', 'gemini-2.5-flash', 'gemini-2.5-pro']);
    // Before the list arrives, or when it cannot be loaded, only the default is allowed.
    expect(serverModelChoices(null, 'gemini-operator').map((m) => m.id)).toEqual(['gemini-operator']);
    expect(serverModelChoices(null, null)).toEqual([]);
  });

  it('replaces a model the server key cannot run, preferring the default', () => {
    const choices = serverModelChoices(listed, 'gemini-2.5-pro');
    expect(pickServerModel('gemini-2.5-flash', choices, 'gemini-2.5-pro')).toBe('gemini-2.5-flash');
    expect(pickServerModel('my-own-model', choices, 'gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(pickServerModel('my-own-model', serverModelChoices(listed, null), null)).toBe('gemini-2.5-flash');
    expect(pickServerModel('anything', [], null)).toBe('');
  });
});

describe('agent links', () => {
  it('builds the curl, MCP and llms.txt lines for the current series', () => {
    const l = agentLinks('https://trace.example', 'td:BTC/USD:1min'.replace('/', '-'));
    expect(l.curl).toBe('curl "https://trace.example/api/v1/agent/chart?seriesKey=td:BTC-USD:1min&bars=100&format=text"');
    expect(l.mcp).toBe('claude mcp add --transport http trace https://trace.example/mcp');
    expect(l.llms).toBe('https://trace.example/llms.txt');
  });

  it('encodes keys outside the contract alphabet and omits series links without a series', () => {
    expect(agentLinks('https://t', 'a b&c').jsonUrl).toBe('https://t/api/v1/agent/chart?seriesKey=a%20b%26c&bars=100');
    expect(agentLinks('https://t', null)).toMatchObject({ curl: null, jsonUrl: null, textUrl: null });
  });
});
