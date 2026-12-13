// What a phone call says, served to Twilio from a one-time link instead of inline TwiML. Three reasons:
// - Twilio trial accounts refuse the Calls API's inline "Twiml" parameter, and only accept a Url.
// - A link lets the call play Trace's own voice (Fish Audio, the same voice as voice mode) instead of Twilio's robot.
// - The call can listen: after the message the person may ask a short question about the chart, answered by their own
//   AI key from engine facts, up to MAX_QUESTIONS times.
// Each call gets a random 144-bit token that lives 15 minutes and is only ever given to Twilio.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export const SCRIPT_TTL_MS = 15 * 60_000;
export const MAX_QUESTIONS = 3;
const MAX_CALLS_HELD = 100;
/** Fish Audio takes about 5.4 s for a whole phone-length clip (measured from the server, 13 Dec). */
const VOICE_TIMEOUT_MS = 9_000;
/** The model's answer, before the voice renders it. */
const ANSWER_TIMEOUT_MS = 6_000;
/** Twilio waits about 15 s for a webhook: what start() and next() may wait for a clip. */
const OPEN_WAIT_MS = 9_000;
const NEXT_WAIT_MS = 13_000;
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

interface HeldCall {
  owner: string;
  seriesKey: string | null;
  /** What the call says first, for Twilio's voice when Trace's voice could not be rendered. */
  openingText: string;
  expires: number;
  turns: PhoneTurn[];
  questions: number;
  audio: Map<string, Buffer>;
  /** Clips (and answers) still being made, by id. */
  jobs: Map<string, Promise<void>>;
  /** The text of each answer, once the model replied. */
  texts: Map<string, string>;
  nextAudio: number;
}

const escapeXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const ASK = 'Anything you want to know about the chart? Just ask.';
const BYE = 'Okay, talk soon. Bye!';
const WAIT = 'Let me check.';

export class CallScripts {
  private readonly calls = new Map<string, HeldCall>();

  constructor(
    /** "https://trace.example": Twilio must reach it, so only a public https origin is usable. */
    private readonly origin: string,
    private readonly speak: SpeakFn | null,
    private readonly answer: AnswerFn | null,
    private readonly canAnswer: CanAnswerFn,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when Twilio can fetch scripts from this server (a public https origin). */
  static usable(origin: string): boolean {
    return /^https:\/\//.test(origin) && !/\/\/(localhost|127\.|\[::1\])/.test(origin);
  }

  /**
   * Holds a call's script and starts rendering Trace's voice for it, then returns the script URL at once: Fish Audio
   * needs about 5 s for a whole clip, which the phone's ringing covers (start() waits for it when they pick up).
   */
  async open(owner: string, seriesKey: string | null, parts: readonly string[]): Promise<string> {
    this.sweep();
    const token = randomBytes(18).toString('base64url');
    const listens = this.answer !== null && this.canAnswer(owner);
    const opening = [...parts, listens ? ASK : 'Bye for now.'].join(' ');
    const call: HeldCall = { owner, seriesKey, openingText: opening, expires: this.now() + SCRIPT_TTL_MS, turns: [{ role: 'assistant', text: parts.join(' ') }], questions: 0, audio: new Map(), jobs: new Map(), texts: new Map(), nextAudio: 0 };
    this.calls.set(token, call);
    this.render(call, 'open', opening);
    if (listens) {
      this.render(call, 'bye', BYE);
      this.render(call, 'wait', WAIT);
    }
    return `${this.origin}/api/v1/phone/call/${token}`;
  }

  /** TwiML for the moment the person picks up. Null when the token is unknown or expired. */
  async start(token: string): Promise<string | null> {
    const call = this.live(token);
    if (!call) return null;
    await this.ready(call, 'open', OPEN_WAIT_MS);
    const listens = this.answer !== null && this.canAnswer(call.owner);
    return this.response(`<Pause length="1"/>${this.say(token, call, 'open', call.openingText)}${listens ? this.listen(token) + this.say(token, call, 'bye', BYE) : ''}`);
  }

  /**
   * The person asked something. Answers immediately with a short "let me check" and a redirect, while the model and
   * the voice work: one webhook could not fit both inside Twilio's 15 s limit. next() delivers the spoken answer.
   */
  async reply(token: string, speech: string): Promise<string | null> {
    const call = this.live(token);
    if (!call) return null;
    const question = speech.trim().slice(0, 300);
    if (!question || !this.answer || call.questions >= MAX_QUESTIONS) return this.response(this.say(token, call, 'bye', BYE));
    call.questions += 1;
    const id = `a${call.nextAudio++}`;
    const history = [...call.turns];
    call.turns.push({ role: 'user', text: question });
    const answer = this.answer;
    call.jobs.set(
      id,
      (async () => {
        const said = (await answer(call.owner, call.seriesKey, question, history, ANSWER_TIMEOUT_MS)) ?? "Sorry, I couldn't work that out just now. Open Trace and ask me there.";
        call.turns.push({ role: 'assistant', text: said });
        const text = call.questions < MAX_QUESTIONS ? `${said} Anything else?` : `${said} That's all from me for now. Bye!`;
        call.texts.set(id, text);
        const buf = this.speak ? await this.speak(text, VOICE_TIMEOUT_MS).catch(() => null) : null;
        if (buf) call.audio.set(id, buf);
      })().catch(() => {}),
    );
    const next = escapeXml(`${this.origin}/api/v1/phone/call/${token}/next/${id}`);
    return this.response(`${this.say(token, call, 'wait', WAIT)}<Redirect method="POST">${next}</Redirect>`);
  }

  /** The spoken answer to question `id`, then listen again (or goodbye after MAX_QUESTIONS). */
  async next(token: string, id: string): Promise<string | null> {
    const call = this.live(token);
    if (!call || !call.jobs.has(id)) return null;
    await this.ready(call, id, NEXT_WAIT_MS);
    const text = call.texts.get(id) ?? "Sorry, that took too long. Open Trace and ask me there. Bye!";
    const more = call.texts.has(id) && call.questions < MAX_QUESTIONS;
    return this.response(`${this.say(token, call, id, text)}${more ? this.listen(token) + this.say(token, call, 'bye', BYE) : ''}`);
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
  private render(call: HeldCall, id: string, text: string): void {
    if (!this.speak) return;
    const speak = this.speak;
    call.jobs.set(
      id,
      speak(text, VOICE_TIMEOUT_MS)
        .then((buf) => {
          if (buf) call.audio.set(id, buf);
        })
        .catch(() => {}),
    );
  }

  /** Waits for a clip's job, at most `ms`. */
  private async ready(call: HeldCall, id: string, ms: number): Promise<void> {
    const job = call.jobs.get(id);
    if (!job) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  private play(token: string, id: string): string {
    return `<Play>${escapeXml(`${this.origin}/api/v1/phone/call/${token}/audio/${id}`)}</Play>`;
  }

  /** Trace's voice when it was rendered, Twilio's neural voice otherwise. */
  private say(token: string, call: HeldCall, id: string, text: string): string {
    return call.audio.has(id) ? this.play(token, id) : `<Say voice="${FALLBACK_VOICE}">${escapeXml(text)}</Say>`;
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
    const next = async (req: import('fastify').FastifyRequest<{ Params: { token: string; id: string } }>, reply: import('fastify').FastifyReply) => xml(reply, await scripts.next(req.params.token, req.params.id));
    sub.post('/api/v1/phone/call/:token/next/:id', next);
    sub.get('/api/v1/phone/call/:token/next/:id', next);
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
