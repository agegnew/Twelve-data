// Voice mode: spoken replies through Fish Audio text-to-speech. The key stays on the server; the browser plays a
// same-origin audio URL, so playback starts while Fish Audio is still sending bytes. Speech recognition runs in the
// browser (Web Speech API) and needs nothing here. Without a key the client uses the browser's own voice.
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RateLimiter } from './auth.ts';
import { ApiError, parseOr400 } from './errors.ts';
import type { Services } from './routes.ts';

const FISH_TTS_URL = 'https://api.fish.audio/v1/tts';
const TIMEOUT_MS = 20_000;
/** One spoken chunk. The client splits answers into sentences, so the first one starts quickly. */
export const MAX_SPEECH_CHARS = 400;

const SpeechQuery = z.object({ text: z.string().trim().min(1).max(MAX_SPEECH_CHARS) });

/**
 * The whole MP3 for one short text (phone calls play a finished file). Null when the voice is not configured, Fish
 * Audio refuses, or it takes longer than `timeoutMs`: the caller then falls back to Twilio's own voice.
 */
export async function fishSpeechBuffer(
  voice: { apiKey: string; model: string; voiceId: string | null },
  text: string,
  timeoutMs: number,
  doFetch: typeof fetch = fetch,
): Promise<Buffer | null> {
  if (!voice.apiKey || !text.trim()) return null;
  try {
    const res = await doFetch(FISH_TTS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${voice.apiKey}`, 'Content-Type': 'application/json', model: voice.model },
      body: JSON.stringify({ text: text.slice(0, 1200), format: 'mp3', mp3_bitrate: 64, latency: 'balanced', normalize: true, ...(voice.voiceId ? { reference_id: voice.voiceId } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

export function registerVoiceRoutes(app: FastifyInstance, s: Services, deps: { fetch?: typeof fetch } = {}): void {
  const doFetch = deps.fetch ?? fetch;
  const { apiKey, model, voiceId, perIpPerHour } = s.config.voice;
  const enabled = apiKey !== '' && perIpPerHour > 0;
  const perSession = new RateLimiter(60, 60_000);
  const perIp = new RateLimiter(Math.max(1, perIpPerHour), 3_600_000);
  const global = new RateLimiter(3_000, 3_600_000);

  app.get('/api/v1/voice/status', async (req) => {
    s.sessions.requireRead(req);
    return { requestId: req.id, tts: enabled ? 'fish_audio' : 'browser' };
  });

  // GET so an <audio> element can stream it. The session cookie is SameSite=Lax, so another site cannot spend it.
  app.get('/api/v1/voice/speech', async (req, reply) => {
    const ctx = s.sessions.requireRead(req);
    if (!enabled) throw new ApiError('FEATURE_NOT_ENABLED', 'Server voice is not configured; the browser voice is used instead.');
    const { text } = parseOr400(SpeechQuery, req.query);
    if (!perSession.take(ctx.sessionId) || !perIp.take(req.ip) || !global.take('all')) {
      throw new ApiError('RATE_LIMITED', 'Too many spoken replies right now; the browser voice is used instead.', { retryAfterSeconds: 60 });
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    req.raw.on('close', () => ac.abort());
    let res: Response;
    try {
      res = await doFetch(FISH_TTS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', model },
        body: JSON.stringify({ text, format: 'mp3', mp3_bitrate: 64, latency: 'balanced', normalize: true, ...(voiceId ? { reference_id: voiceId } : {}) }),
        signal: ac.signal,
      });
    } catch {
      clearTimeout(timer);
      throw new ApiError('UPSTREAM_UNAVAILABLE', 'The voice service did not answer.', { retryable: true });
    }
    if (!res.ok || !res.body) {
      clearTimeout(timer);
      req.log.warn({ status: res.status }, 'voice: Fish Audio refused the request');
      throw new ApiError('UPSTREAM_UNAVAILABLE', 'The voice service refused the request.', { retryable: false });
    }
    const audio = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>);
    audio.on('close', () => clearTimeout(timer));
    audio.on('error', () => clearTimeout(timer));
    return reply.header('Content-Type', 'audio/mpeg').header('Cache-Control', 'no-store').send(audio);
  });
}
