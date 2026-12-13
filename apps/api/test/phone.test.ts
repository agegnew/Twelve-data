// Phone calls (apps/api/src/phone): number handling, the AI's @phone/@call/@remind lines, and the service end to end
// with a fake Twilio (no real call is ever placed by these tests).
import type { Bar } from '@trace/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractActions } from '../src/ai/chartActions.ts';
import { levelFacts } from '../src/ai/chartDraw.ts';
import { buildApp, type BuiltApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { SYNTHETIC_IDENTITY } from '../src/market/syntheticFeed.ts';
import { maskPhone, normalizePhone, phoneInMessage } from '../src/phone/numbers.ts';
import { spokenSymbol } from '../src/phone/speech.ts';
import { sayTwiml } from '../src/phone/twilio.ts';

const ORIGIN = 'http://localhost:5173';
const TWILIO = { TWILIO_ACCOUNT_SID: 'AC_test', TWILIO_AUTH_TOKEN: 'test-token', TWILIO_FROM_NUMBER: '+1 555 000 1111' };
const config = (env: Record<string, string> = {}) =>
  loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000', ...env });

describe('phone numbers', () => {
  it('normalises international numbers and refuses the rest', () => {
    expect(normalizePhone('+971 50-012 3456')).toBe('+971500123456');
    expect(normalizePhone('00971500123456')).toBe('+971500123456');
    expect(normalizePhone('(+1) 555.000.1111')).toBe('+15550001111');
    expect(normalizePhone('0500123456')).toBeNull(); // no country code
    expect(normalizePhone('+0123456789')).toBeNull();
    expect(normalizePhone('+1234')).toBeNull();
    expect(normalizePhone('call me')).toBeNull();
  });

  it('masks all but the last four digits', () => {
    expect(maskPhone('+971500123456')).toBe('+971 ••• 3456');
    expect(maskPhone('+971500123456')).not.toContain('5001');
  });

  it('accepts a number only when the person wrote it', () => {
    expect(phoneInMessage('+971500123456', 'yes call me on +971 50 012 3456')).toBe(true);
    expect(phoneInMessage('+971500123456', 'my number is 050 012 3456')).toBe(true);
    expect(phoneInMessage('+971500123456', 'yes please call me')).toBe(false);
    expect(phoneInMessage('+971500123457', 'my number is 050 012 3456')).toBe(false);
    // Voice input spells the digits out (as a real transcript arrives).
    expect(phoneInMessage('+971500123456', 'call me on the number of zero five zero zero one two three four five six')).toBe(true);
    expect(phoneInMessage('+971500123456', 'zero five double zero one two three four five six')).toBe(true);
    expect(phoneInMessage('+971500123456', 'zero five zero zero one two three four five seven')).toBe(false);
  });

  it('speaks symbols and escapes the script', () => {
    expect(spokenSymbol('BTC/USD')).toBe('Bitcoin dollar');
    expect(spokenSymbol('AAPL')).toBe('A A P L');
    expect(sayTwiml(['a < b & "c"'])).toContain('<Say>a &lt; b &amp; &quot;c&quot;</Say>');
  });
});

const bar = (i: number, c: string): Bar =>
  ({ id: `b${i}`, time: { kind: 'instant', timestamp: new Date(Date.UTC(2026, 11, 12, 10, i)).toISOString().replace('.000Z', 'Z') }, endAt: null, open: c, high: c, low: c, close: c, volume: null, origin: 'provider_history', quality: {} }) as unknown as Bar;
const bars = ['100', '101', '102', '103', '104', '105'].map((c, i) => bar(i, c));
const ctx = (message: string) => ({ ledger: levelFacts('snp_a1', bars, 'USD'), bars, index: new Map(bars.map((b, i) => [b.id, i])), message });

describe('phone actions from the AI', () => {
  it('saves only a number from the message, and reads @call and @remind', () => {
    const r = extractActions('Done, I will ring you.\n@phone +971500123456\n@call 103 Breakout\n@remind 30m Check the breakout', ctx('call me at +971 50 012 3456 if it breaks 103'));
    expect(r.text).toBe('Done, I will ring you.');
    expect(r.actions).toEqual([
      { kind: 'phone', number: '+971500123456' },
      { kind: 'call', price: '103', label: 'Breakout' },
      { kind: 'remind', minutes: 30, text: 'Check the breakout' },
    ]);
  });

  it('drops an invented number, an unverifiable price and a bad delay', () => {
    const r = extractActions('Ok.\n@phone +971500000000\n@call 777 Nowhere\n@remind 3d x\n@remind 0m x\n@remind 2h Gold', ctx('yes call me'));
    expect(r.actions).toEqual([{ kind: 'remind', minutes: 120, text: 'Gold' }]);
  });
});

describe('phone service', { timeout: 30_000 }, () => {
  let built: BuiltApp | null = null;
  afterEach(async () => {
    await built?.app.close();
    built = null;
  });

  async function start(env: Record<string, string>, twilio?: ReturnType<typeof vi.fn>) {
    built = await buildApp(config(env), twilio ? { phoneFetch: twilio as unknown as typeof fetch } : {});
    const app = built.app;
    const s = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
    const c = { cookie: String(s.headers['set-cookie']).split(';')[0]!, csrf: s.json().csrfToken as string };
    const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
      app.inject({ method, url, payload: payload as object, headers: { cookie: c.cookie, 'x-csrf-token': c.csrf, origin: ORIGIN } });
    return { app, call, built };
  }

  const okTwilio = () => vi.fn(async () => new Response(JSON.stringify({ sid: 'CA123', status: 'queued' }), { status: 201 }));
  const formOf = (f: ReturnType<typeof vi.fn>, n = 0) => new URLSearchParams(String((f.mock.calls[n] as unknown as [string, RequestInit])[1].body));

  it('is off without Twilio credentials', async () => {
    const { call } = await start({});
    const st = await call('GET', '/api/v1/phone');
    expect(st.statusCode).toBe(200);
    expect(st.json()).toMatchObject({ enabled: false, number: null, callsLeftToday: 0 });
    const put = await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    expect(put.statusCode).toBe(422);
    expect(put.json().error.code).toBe('FEATURE_NOT_ENABLED');
  });

  it('saves a number, never returns it whole, and refuses local forms', async () => {
    const { call } = await start(TWILIO, okTwilio());
    expect((await call('PUT', '/api/v1/phone/number', { number: '050 012 3456' })).statusCode).toBe(400);
    const put = await call('PUT', '/api/v1/phone/number', { number: '+971 50 012 3456' });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ enabled: true, number: '+971 ••• 3456', last4: '3456' });
    expect(put.body).not.toContain('500123456');
  });

  it('phones once when the live price crosses the level, and the alert is then gone', async () => {
    const twilio = okTwilio();
    const { call, built } = await start(TWILIO, twilio);
    const key = SYNTHETIC_IDENTITY.seriesKey;
    const buf = built.market.get(key)!;
    const last = buf.last()!;
    const level = (Number(last.close) + 5).toFixed(2);

    expect((await call('POST', '/api/v1/phone/alerts', { seriesKey: key, price: level, label: 'Breakout' })).json().error.code).toBe('UNSUPPORTED_OPERATION'); // no number yet
    await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    const armed = await call('POST', '/api/v1/phone/alerts', { seriesKey: key, price: level, label: 'Breakout' });
    expect(armed.statusCode).toBe(200);
    expect(armed.json().alert).toMatchObject({ seriesKey: key, price: String(Number(level)), side: 'below' });
    expect(armed.json().alerts).toHaveLength(1);

    // Not crossed yet: no call.
    buf.upsert([{ ...last, close: (Number(level) - 1).toFixed(2), high: (Number(level) - 1).toFixed(2) }], 'correction');
    expect(twilio).not.toHaveBeenCalled();

    // Crossed: one call, to the saved number, saying the level.
    buf.upsert([{ ...last, close: (Number(level) + 1).toFixed(2), high: (Number(level) + 1).toFixed(2) }], 'correction');
    await vi.waitFor(() => expect(twilio).toHaveBeenCalledTimes(1));
    const [url, init] = twilio.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC_test/Calls.json');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from('AC_test:test-token').toString('base64')}`);
    const form = formOf(twilio);
    expect(form.get('To')).toBe('+971500123456');
    expect(form.get('From')).toBe('+15550001111');
    expect(form.get('TimeLimit')).toBe('60');
    expect(form.get('Twiml')).toContain(`rose above ${String(Number(level))}`);

    // One-shot: a second crossing does not call again.
    buf.upsert([{ ...last, close: (Number(level) + 2).toFixed(2), high: (Number(level) + 2).toFixed(2) }], 'correction');
    await new Promise((r) => setTimeout(r, 20));
    expect(twilio).toHaveBeenCalledTimes(1);
    const st = (await call('GET', '/api/v1/phone')).json();
    expect(st.alerts).toHaveLength(0);
    expect(st.calls[0]).toMatchObject({ kind: 'alert', status: 'placed' });
  });

  it('cancels a phone alert by level (the bell turned off) and by id', async () => {
    const twilio = okTwilio();
    const { call, built } = await start(TWILIO, twilio);
    const key = SYNTHETIC_IDENTITY.seriesKey;
    const close = Number(built.market.get(key)!.last()!.close);
    await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    await call('POST', '/api/v1/phone/alerts', { seriesKey: key, price: (close + 5).toFixed(2), label: 'a' });
    const b = (await call('POST', '/api/v1/phone/alerts', { seriesKey: key, price: (close - 5).toFixed(2), label: 'b' })).json();
    expect(b.alerts).toHaveLength(2);
    expect((await call('POST', '/api/v1/phone/alerts/remove', { seriesKey: key, price: (close + 5).toFixed(2) })).json().alerts).toHaveLength(1);
    expect((await call('DELETE', `/api/v1/phone/alerts/${b.alert.id}`)).json().alerts).toHaveLength(0);
    expect((await call('DELETE', `/api/v1/phone/alerts/${b.alert.id}`)).statusCode).toBe(404);
  });

  it("does not let another session cancel or see someone's alert", async () => {
    const twilio = okTwilio();
    const { call, built, app } = await start(TWILIO, twilio);
    const key = SYNTHETIC_IDENTITY.seriesKey;
    const close = Number(built.market.get(key)!.last()!.close);
    await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    const a = (await call('POST', '/api/v1/phone/alerts', { seriesKey: key, price: (close + 5).toFixed(2), label: 'a' })).json().alert;
    const s2 = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
    const h2 = { cookie: String(s2.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': s2.json().csrfToken as string, origin: ORIGIN };
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/phone/alerts/${a.id}`, headers: h2 })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/phone', headers: h2 })).json()).toMatchObject({ number: null, alerts: [] });
  });

  it('calls with a reminder when it is due', async () => {
    const twilio = okTwilio();
    const { call, built } = await start(TWILIO, twilio);
    await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    const r = await call('POST', '/api/v1/phone/reminders', { minutes: 30, text: 'Check gold <now>' });
    expect(r.statusCode).toBe(200);
    expect(r.json().reminders).toHaveLength(1);
    await built.phone.fireReminder(r.json().reminder.id);
    expect(twilio).toHaveBeenCalledTimes(1);
    expect(formOf(twilio).get('Twiml')).toContain('Check gold now');
    expect((await call('GET', '/api/v1/phone')).json().reminders).toHaveLength(0);
    expect((await call('POST', '/api/v1/phone/reminders', { minutes: 2000, text: 'x' })).statusCode).toBe(400);
  });

  it("explains Twilio's refusal and records the failed call", async () => {
    const twilio = vi.fn(async () => new Response(JSON.stringify({ code: 21219, message: 'unverified', status: 400 }), { status: 400 }));
    const { call } = await start(TWILIO, twilio);
    await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    const t = await call('POST', '/api/v1/phone/test');
    expect(t.statusCode).toBe(503);
    expect(t.json().error.message).toContain('trial account can only call numbers verified');
    expect((await call('GET', '/api/v1/phone')).json().calls[0]).toMatchObject({ kind: 'test', status: 'failed' });
  });

  it('caps calls per session per hour and per day', async () => {
    const twilio = okTwilio();
    const { call } = await start({ ...TWILIO, TRACE_PHONE_CALLS_PER_DAY: '3' }, twilio);
    await call('PUT', '/api/v1/phone/number', { number: '+971500123456' });
    for (let i = 0; i < 3; i++) expect((await call('POST', '/api/v1/phone/test')).statusCode).toBe(200);
    const fourth = await call('POST', '/api/v1/phone/test');
    expect(fourth.statusCode).toBe(503);
    expect(fourth.json().error.message).toContain('used its phone calls for today');
    expect(twilio).toHaveBeenCalledTimes(3);
    expect((await call('GET', '/api/v1/phone')).json().callsLeftToday).toBe(0);
  });
});
