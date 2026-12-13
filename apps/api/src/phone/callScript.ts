// What a phone call says, served to Twilio from a one-time link instead of inline TwiML. Three reasons:
// - Twilio trial accounts refuse the Calls API's inline "Twiml" parameter, and only accept a Url.
// - A link lets the call play Trace's own voice (Fish Audio, the same voice as voice mode). While a clip is still being
//   made the call holds in silence; Twilio's voice is used only when Fish Audio is not configured at all, or failed the
//   opening twice (so the alert is still delivered).
// - The call can listen: after the message the person may ask a short question about the chart, answered by their own
//   AI key from engine facts, up to MAX_QUESTIONS times.
// Each call gets a random 144-bit token that lives 15 minutes and is only ever given to Twilio.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export const SCRIPT_TTL_MS = 15 * 60_000;
export const MAX_QUESTIONS = 3;
const MAX_CALLS_HELD = 100;
/** Fish Audio takes about 5.4 s for a whole phone-length clip (measured from the server, 13 Dec). */
const VOICE_TIMEOUT_MS = 12_000;
/** The model's answer, before the voice renders it. */
const ANSWER_TIMEOUT_MS = 12_000;
/** Twilio waits about 15 s for a webhook: one webhook waits at most this long, then holds and asks again. */
export const HOLD_MS = 8_000;
/** Give up waiting for one clip after this long in total. */
const MAX_HOLD_MS = 40_000;
/** Only when Fish Audio is not configured at all (local runs) does Twilio's voice speak. */
const FALLBACK_VOICE = 'Polly.Joanna-Neural';

export type SpeakFn = (text: string, timeoutMs: number) => Promise<Buffer | null>;
export interface PhoneTurn {
  role: 'user' | 'assistant';
  text: string;
}
/** Answers a spoken question for this person (null: cannot, e.g. no AI key). Never throws. */
export type AnswerFn = (owner: string, seriesKey: string | null, question: string, history: readonly PhoneTurn[], timeoutMs: number) => Promise<string | null>;
/** Whether this person can be answered at all (an AI provider and model are set up). */
export type CanAnswerFn = (owner: string) => boolean;
export type CallLog = (msg: string, data?: Record<string, unknown>) => void;

interface Clip {
  text: string;
  job: Promise<void>;
  started: number;
  done: boolean;
  tries: number;
}
interface Answer {
  started: number;
  /** null while the model is thinking; [] when it failed; else the clip ids, in order. */
  parts: string[] | null;
  done: Promise<void>;
  last: boolean;
}
interface HeldCall {
  owner: string;
  seriesKey: string | null;
  openingText: string;
  listens: boolean;
  expires: number;
  turns: PhoneTurn[];
  questions: number;
  audio: Map<string, Buffer>;
  clips: Map<string, Clip>;
  answers: Map<string, Answer>;
  nextAudio: number;
  opened: boolean;
  /** Clips are voiced one at a time: Fish Audio slows every clip down when several render at once (8.2 s instead of 5.8 s). */
  queue: Promise<void>;
}

const escapeXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const ASK = 'Anything you want to know about the chart? Just ask.';
const BYE = 'Okay, talk soon. Bye!';
const WAIT = 'Let me check.';
const SORRY = "Sorry, I couldn't get that one. You can ask me again in Trace.";

/** "A. B. C." -> ["A.", "B. C."]: the first sentence is voiced (and played) while the rest renders. */
export function splitForVoice(text: string): string[] {
  const m = text.match(/^(.{12,}?[.!?])\s+(\S[\s\S]*)$/);
  return m ? [m[1]!, m[2]!] : [text];
}

export class CallScripts {
  private readonly calls = new Map<string, HeldCall>();

  constructor(
    /** "https://trace.example": Twilio must reach it, so only a public https origin is usable. */
    private readonly origin: string,
    private readonly speak: SpeakFn | null,
    private readonly answer: AnswerFn | null,
    private readonly canAnswer: CanAnswerFn,
    private readonly now: () => number = Date.now,
    private readonly log: CallLog = () => {},
  ) {}

  /** True when Twilio can fetch scripts from this server (a public https origin). */
  static usable(origin: string): boolean {
    return /^https:\/\//.test(origin) && !/\/\/(localhost|127\.|\[::1\])/.test(origin);
  }

  /**
   * Holds a call's script and starts rendering Trace's voice for it, then returns the script URL at once: the phone's
   * ringing covers the rendering. The short phrases a call may need later are rendered now too.
   */
  async open(owner: string, seriesKey: string | null, parts: readonly string[]): Promise<string> {
    this.sweep();
    const token = randomBytes(18).toString('base64url');
    const listens = this.answer !== null && this.canAnswer(owner);
    const opening = [...parts, listens ? ASK : 'Bye for now.'].join(' ');
    const call: HeldCall = {
      owner, seriesKey, openingText: opening, listens, expires: this.now() + SCRIPT_TTL_MS, turns: [{ role: 'assistant', text: parts.join(' ') }],
      questions: 0, audio: new Map(), clips: new Map(), answers: new Map(), nextAudio: 0, opened: false, queue: Promise.resolve(),
    };
    this.calls.set(token, call);
    this.render(call, 'open', opening);
    if (listens) {
      this.render(call, 'wait', WAIT);
      this.render(call, 'bye', BYE);
      this.render(call, 'sorry', SORRY);
    }
    return `${this.origin}/api/v1/phone/call/${token}`;
  }

  /** TwiML for the moment the person picks up (and while the opening is still being voiced). Null: unknown token. */
  async start(token: string): Promise<string | null> {
    const call = this.live(token);
    if (!call) return null;
    const lead = call.opened ? '' : '<Pause length="1"/>';
    call.opened = true;
    const clip = await this.clipReady(call, 'open');
    if (clip === 'pending') return this.hold(`${this.origin}/api/v1/phone/call/${token}`);
    if (clip === 'failed') {
      // The alert itself must still be delivered: Twilio's voice speaks only if Fish failed the opening twice.
      this.log('phone: opening not voiced by Fish', { tries: call.clips.get('open')?.tries ?? 0 });
      return this.response(`${lead}<Say voice="${FALLBACK_VOICE}">${escapeXml(call.openingText)}</Say>${call.listens ? this.listen(token) + this.voice(token, call, 'bye') : ''}`);
    }
    return this.response(`${lead}${this.play(token, 'open')}${call.listens ? this.listen(token) + this.voice(token, call, 'bye') : ''}`);
  }

  /**
   * The person asked something. Answers at once with "let me check" and a redirect, while the model and the voice work;
   * next() then plays the answer, one sentence at a time.
   */
  async reply(token: string, speech: string): Promise<string | null> {
    const call = this.live(token);
    if (!call) return null;
    const question = speech.trim().slice(0, 300);
    if (!question || !this.answer || call.questions >= MAX_QUESTIONS) return this.response(this.voice(token, call, 'bye'));
    call.questions += 1;
    const id = `a${call.nextAudio++}`;
    const history = [...call.turns];
    call.turns.push({ role: 'user', text: question });
    const last = call.questions >= MAX_QUESTIONS;
    const answer = this.answer;
    const entry: Answer = { started: this.now(), parts: null, done: Promise.resolve(), last };
    entry.done = (async () => {
      const t0 = this.now();
      const said = await answer(call.owner, call.seriesKey, question, history, ANSWER_TIMEOUT_MS).catch(() => null);
      if (!said) {
        this.log('phone: no answer', { ms: this.now() - t0 });
        entry.parts = [];
        return;
      }
      call.turns.push({ role: 'assistant', text: said });
      const pieces = splitForVoice(`${said} ${last ? "That's all from me for now. Bye!" : 'Anything else?'}`);
      entry.parts = pieces.map((text, k) => {
        const clipId = `${id}.${k}`;
        this.render(call, clipId, text);
        return clipId;
      });
      this.log('phone: answered', { ms: this.now() - t0, parts: pieces.length });
    })().catch(() => {
      entry.parts = [];
    });
    call.answers.set(id, entry);
    const next = escapeXml(`${this.origin}/api/v1/phone/call/${token}/next/${id}/0`);
    return this.response(`${this.voice(token, call, 'wait')}<Redirect method="POST">${next}</Redirect>`);
  }

  /** Part `part` of the answer to question `id`; after the last part, listen again (or goodbye after MAX_QUESTIONS). */
  async next(token: string, id: string, part = 0): Promise<string | null> {
    const call = this.live(token);
    const entry = call?.answers.get(id);
    if (!call || !entry) return null;
    const self = `${this.origin}/api/v1/phone/call/${token}/next/${id}/${part}`;
    const after = entry.last ? '' : this.listen(token) + this.voice(token, call, 'bye');
    if (entry.parts === null) {
      await this.within(entry.done, HOLD_MS);
      if (entry.parts === null) {
        if (this.now() - entry.started < MAX_HOLD_MS) return this.hold(self);
        entry.parts = [];
      }
    }
    if (entry.parts.length === 0) {
      if ((await this.clipReady(call, 'sorry')) === 'pending') return this.hold(self);
      return this.response(this.voice(token, call, 'sorry') + after);
    }
    const clipId = entry.parts[part];
    if (!clipId) return this.response(after);
    const state = await this.clipReady(call, clipId);
    if (state === 'pending') return this.hold(self);
    const more = part + 1 < entry.parts.length;
    const go = more ? `<Redirect method="POST">${escapeXml(`${this.origin}/api/v1/phone/call/${token}/next/${id}/${part + 1}`)}</Redirect>` : after;
    if (state === 'failed') {
      this.log('phone: answer part not voiced', { part });
      return this.response(part === 0 && !more ? this.voice(token, call, 'sorry') + go : go);
    }
    return this.response(this.play(token, clipId) + go);
  }

  /** The MP3 behind a <Play>. */
  audio(token: string, id: string): Buffer | null {
    return this.live(token)?.audio.get(id) ?? null;
  }

  private live(token: string): HeldCall | null {
    const call = this.calls.get(token);
    if (!call) return null;
    if (call.expires <= this.now()) {
      this.calls.delete(token);
      return null;
    }
    return call;
  }

  private sweep(): void {
    const now = this.now();
    for (const [t, c] of this.calls) if (c.expires <= now) this.calls.delete(t);
    while (this.calls.size >= MAX_CALLS_HELD) this.calls.delete(this.calls.keys().next().value!);
  }

  /** Starts rendering one clip in Trace's voice (kept as a job, so a webhook can wait for it). */
  private render(call: HeldCall, id: string, text: string, tries = 1): void {
    if (!this.speak) return;
    const speak = this.speak;
    const clip: Clip = { text, started: this.now(), done: false, tries, job: Promise.resolve() };
    clip.job = call.queue
      .then(() => {
        clip.started = this.now();
        return speak(text, VOICE_TIMEOUT_MS);
      })
      .then((buf) => {
        if (buf) call.audio.set(id, buf);
      })
      .catch(() => {})
      .finally(() => {
        clip.done = true;
      });
    call.queue = clip.job;
    call.clips.set(id, clip);
  }

  /** Waits (at most HOLD_MS) for a clip: ready, still pending, or failed (rendered twice without audio). */
  private async clipReady(call: HeldCall, id: string): Promise<'ready' | 'pending' | 'failed'> {
    if (call.audio.has(id)) return 'ready';
    const clip = call.clips.get(id);
    if (!clip) return 'failed';
    await this.within(clip.job, HOLD_MS);
    if (call.audio.has(id)) return 'ready';
    if (!clip.done) return this.now() - clip.started < MAX_HOLD_MS ? 'pending' : 'failed';
    if (clip.tries < 2) {
      this.render(call, id, clip.text, clip.tries + 1);
      return 'pending';
    }
    return 'failed';
  }

  private async within(p: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** Silence while Trace's voice is still being made, then Twilio asks again. */
  private hold(url: string): string {
    return this.response(`<Pause length="1"/><Redirect method="POST">${escapeXml(url)}</Redirect>`);
  }

  private play(token: string, id: string): string {
    return `<Play>${escapeXml(`${this.origin}/api/v1/phone/call/${token}/audio/${id}`)}</Play>`;
  }

  /** A short phrase in Trace's voice; without Fish configured, Twilio's voice; if Fish failed it, a short pause. */
  private voice(token: string, call: HeldCall, id: 'wait' | 'bye' | 'sorry'): string {
    if (call.audio.has(id)) return this.play(token, id);
    if (!this.speak) return `<Say voice="${FALLBACK_VOICE}">${escapeXml(id === 'wait' ? WAIT : id === 'bye' ? BYE : SORRY)}</Say>`;
    return id === 'wait' ? '<Pause length="1"/>' : '';
  }

  private listen(token: string): string {
    const action = escapeXml(`${this.origin}/api/v1/phone/call/${token}/reply`);
    return `<Gather input="speech" action="${action}" method="POST" speechTimeout="auto" timeout="6" language="en-US"></Gather>`;
  }

  private response(body: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
  }
}

/** The URLs Twilio fetches. No session: the unguessable, short-lived token is the only key. */
export function registerCallScriptRoutes(app: FastifyInstance, scripts: CallScripts): void {
  void app.register(async (sub) => {
    // Twilio posts its webhooks as an HTML form.
    sub.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16_384 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    const xml = (reply: import('fastify').FastifyReply, body: string | null) =>
      body === null ? reply.code(404).type('text/plain').send('Unknown or expired call.') : reply.type('text/xml').header('Cache-Control', 'no-store').send(body);
    const start = async (req: import('fastify').FastifyRequest<{ Params: { token: string } }>, reply: import('fastify').FastifyReply) => xml(reply, await scripts.start(req.params.token));
    const next = async (req: import('fastify').FastifyRequest<{ Params: { token: string; id: string; part?: string } }>, reply: import('fastify').FastifyReply) =>
      xml(reply, await scripts.next(req.params.token, req.params.id, Math.min(9, Number(req.params.part ?? 0) || 0)));
    sub.post('/api/v1/phone/call/:token/next/:id/:part', next);
    sub.get('/api/v1/phone/call/:token/next/:id/:part', next);
    sub.post('/api/v1/phone/call/:token/next/:id', next);
    sub.get('/api/v1/phone/call/:token', start);
    sub.post('/api/v1/phone/call/:token', start);
    sub.post<{ Params: { token: string }; Body: Record<string, string> | undefined }>('/api/v1/phone/call/:token/reply', async (req, reply) =>
      xml(reply, await scripts.reply(req.params.token, typeof req.body?.SpeechResult === 'string' ? req.body.SpeechResult : '')),
    );
    sub.get<{ Params: { token: string; id: string } }>('/api/v1/phone/call/:token/audio/:id', async (req, reply) => {
      const buf = scripts.audio(req.params.token, req.params.id);
      return buf ? reply.type('audio/mpeg').header('Cache-Control', 'no-store').send(buf) : reply.code(404).type('text/plain').send('Unknown audio.');
    });
  });
}
