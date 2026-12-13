// Phone calls that work on a Twilio trial account and sound like Trace: the script is served from a one-time link,
// voiced by Fish Audio (Twilio's neural voice as fallback), and the call listens for up to three questions.
import { describe, expect, it, vi } from 'vitest';
import { extractActions } from '../src/ai/chartActions.ts';
import { addPhoneReferences } from '../src/ai/agent.ts';
import { applyNumberFirewall, ReferenceNumbers } from '../src/ai/numberFirewall.ts';
import { CallScripts, HOLD_MS, SCRIPT_TTL_MS, splitForVoice } from '../src/phone/callScript.ts';
import { speakableAnswer } from '../src/phone/converse.ts';
import { placeCall } from '../src/phone/twilio.ts';

const account = { accountSid: 'AC00000000000000000000000000000000', authToken: 'token', from: '+15550001111' };
const form = (f: ReturnType<typeof vi.fn>, n: number) => new URLSearchParams(String((f.mock.calls[n] as unknown as [string, RequestInit])[1].body));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('placeCall', () => {
  it('sends the script link with ring and length limits', async () => {
    const f = vi.fn(async () => json(201, { sid: 'CA1' }));
    const out = await placeCall(account, '+971500000000', { url: 'https://trace.test/api/v1/phone/call/t' }, f as unknown as typeof fetch);
    expect(out).toEqual({ ok: true, sid: 'CA1' });
    const p = form(f, 0);
    expect(p.get('Url')).toBe('https://trace.test/api/v1/phone/call/t');
    expect(p.get('Twiml')).toBeNull();
    expect(p.get('Timeout')).toBe('30');
    expect(p.get('TimeLimit')).toBe('60');
  });

  it('retries once with only the link when a trial account refuses the limits', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(json(400, { code: 0, message: 'Invalid or disallowed parameters provided - trial accounts have limited parameter access, upgrade your account to unlock full functionality' }))
      .mockResolvedValueOnce(json(201, { sid: 'CA2' }));
    const out = await placeCall(account, '+971500000000', { url: 'https://trace.test/x' }, f as unknown as typeof fetch);
    expect(out).toEqual({ ok: true, sid: 'CA2' });
    expect(f).toHaveBeenCalledTimes(2);
    expect(form(f, 1).get('Timeout')).toBeNull();
    expect(form(f, 1).get('Url')).toBe('https://trace.test/x');
  });

  it('does not retry other refusals', async () => {
    const f = vi.fn(async () => json(400, { code: 21219, message: 'unverified' }));
    const out = await placeCall(account, '+971500000000', { url: 'https://trace.test/x' }, f as unknown as typeof fetch);
    expect(out.ok).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('CallScripts', () => {
  const mp3 = Buffer.from('ID3fake');
  const tokenOf = (url: string) => url.split('/').pop()!;
  const answerer = (text: string | null) =>
    vi.fn(async (_o: string, _s: string | null, _q: string, _h: ReadonlyArray<{ role: string }>, _ms: number) => text);

  it('only uses a public https origin', () => {
    expect(CallScripts.usable('https://trace.42studio.fit')).toBe(true);
    expect(CallScripts.usable('http://localhost:5173')).toBe(false);
    expect(CallScripts.usable('https://localhost:5173')).toBe(false);
  });

  it('splits an answer so the first sentence plays while the rest is voiced', () => {
    expect(splitForVoice('Price is at 1.08 now. It has been flat. Anything else?')).toEqual(['Price is at 1.08 now.', 'It has been flat. Anything else?']);
    expect(splitForVoice('Flat. Anything else?')).toEqual(['Flat. Anything else?']);
  });

  it("speaks only in Trace's voice: opening, 'let me check', the answer in parts, and listens again", async () => {
    const speak = vi.fn(async (_text: string, _ms: number) => mp3);
    const answer = answerer('BTC is at 47,600, just above support. Sellers have been in control for an hour.');
    const s = new CallScripts('https://trace.test', speak, answer, () => true);
    const t = tokenOf(await s.open('ses_1', 'k1', ['Bitcoin fell below 47,650.']));
    const start = (await s.start(t))!;
    expect(start).toContain(`<Play>https://trace.test/api/v1/phone/call/${t}/audio/open</Play>`);
    expect(start).toContain('<Gather input="speech"');
    expect(speak.mock.calls[0]![0]).toContain('Bitcoin fell below 47,650. Anything you want to know');

    const r = (await s.reply(t, 'where is support'))!;
    expect(r).toContain('/audio/wait</Play>');
    expect(r).toContain(`<Redirect method="POST">https://trace.test/api/v1/phone/call/${t}/next/a0/0</Redirect>`);
    const p0 = (await s.next(t, 'a0', 0))!;
    expect(p0).toContain('/audio/a0.0</Play>');
    expect(p0).toContain('/next/a0/1</Redirect>');
    expect(p0).not.toContain('<Gather');
    const p1 = (await s.next(t, 'a0', 1))!;
    expect(p1).toContain('/audio/a0.1</Play>');
    expect(p1).toContain('<Gather');
    for (const xml of [start, r, p0, p1]) expect(xml).not.toContain('<Say');
    expect(speak.mock.calls.map((c) => c[0])).toContain('Sellers have been in control for an hour. Anything else?');
  });

  it("says sorry in Trace's voice when the model cannot answer", async () => {
    const s = new CallScripts('https://trace.test', vi.fn(async () => mp3), answerer(null), () => true);
    const t = tokenOf(await s.open('ses_1', null, ['Hi.']));
    await s.start(t);
    await s.reply(t, 'what now');
    const n = (await s.next(t, 'a0', 0))!;
    expect(n).toContain('/audio/sorry</Play>');
    expect(n).not.toContain('<Say');
  });

  it('holds in silence while the voice is still being made, instead of switching voices', async () => {
    vi.useFakeTimers();
    try {
      let finish: (b: Buffer) => void = () => {};
      const speak = vi.fn((text: string) => (text.startsWith('Hi.') ? new Promise<Buffer>((r) => (finish = r)) : Promise.resolve(mp3)));
      const s = new CallScripts('https://trace.test', speak, answerer('ok.'), () => true);
      const t = tokenOf(await s.open('ses_1', null, ['Hi.']));
      const first = s.start(t);
      await vi.advanceTimersByTimeAsync(HOLD_MS + 10);
      const held = (await first)!;
      expect(held).toContain(`<Pause length="1"/><Redirect method="POST">https://trace.test/api/v1/phone/call/${t}</Redirect>`);
      expect(held).not.toContain('<Say');
      finish(mp3);
      const again = (await s.start(t))!;
      expect(again).toContain('/audio/open</Play>');
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses Twilio's voice only without Fish Audio, and only for the opening when Fish failed it twice", async () => {
    const noFish = new CallScripts('https://trace.test', null, vi.fn(), () => false);
    const t1 = tokenOf(await noFish.open('ses_1', null, ['Reminder: check gold & silver.']));
    expect(await noFish.start(t1)).toContain('<Say voice="Polly.Joanna-Neural">Reminder: check gold &amp; silver. Bye for now.</Say>');

    const failing = vi.fn(async () => null);
    const s = new CallScripts('https://trace.test', failing, vi.fn(), () => false);
    const t2 = tokenOf(await s.open('ses_1', null, ['Hi.']));
    expect(await s.start(t2)).toContain('<Redirect'); // first failure: render again and hold
    const last = (await s.start(t2))!;
    expect(last).toContain('<Say voice="Polly.Joanna-Neural">Hi. Bye for now.</Say>');
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('forgets a call after its time to live', async () => {
    let now = 1_000;
    const s = new CallScripts('https://trace.test', null, null, () => false, () => now);
    const t = tokenOf(await s.open('ses_1', null, ['Hi.']));
    expect(await s.start(t)).not.toBeNull();
    now += SCRIPT_TTL_MS;
    expect(await s.start(t)).toBeNull();
    expect(await s.start('made-up-token')).toBeNull();
  });

  it('makes model text speakable', () => {
    expect(speakableAnswer('**Price** is at {{fact:last}} `1.08`\n- flat')).toBe('Price is at 1.08 - flat');
  });
});

describe('phone numbers across the conversation', () => {
  const ctx = (message: string, personEarlier?: string) => ({ ledger: [], bars: [], index: new Map<string, number>(), message, ...(personEarlier ? { personEarlier } : {}) });

  it('saves a number the person gave in an earlier message', () => {
    const r = extractActions('Done.\n@phone +971500123456\n@remind 1m EUR/USD update', ctx('yes call me now', 'my number is 050 012 3456'));
    expect(r.actions).toContainEqual({ kind: 'phone', number: '+971500123456' });
  });

  it('never saves a number the person did not give', () => {
    expect(extractActions('@phone +971500123456', ctx('yes call me now', 'call me later')).actions).toEqual([]);
  });

  it('lets the answer say "the number ending 3456" without flagging it', () => {
    const refs = new ReferenceNumbers();
    addPhoneReferences(refs, 'yes\nmy number is +971 50 012 3456');
    const check = applyNumberFirewall({ answer: 'Calling you on the number ending 3456.', ledger: [], references: refs }).numberCheck;
    expect(check.unverified).toEqual([]);
    // Ordinary numbers in the person's text are not turned into phone references.
    const plain = new ReferenceNumbers();
    addPhoneReferences(plain, 'alert me at 1.0791');
    expect(applyNumberFirewall({ answer: 'ending 0791', ledger: [], references: plain }).numberCheck.unverified).toEqual(['0791']);
  });
});
