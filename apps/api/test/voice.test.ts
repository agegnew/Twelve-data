import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { EngineGate } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';

const ORIGIN = 'http://localhost:5173';
const config = (env: Record<string, string> = {}) =>
  loadConfig({ NODE_ENV: 'test', TRACE_DATABASE_PATH: ':memory:', TRACE_LOG_LEVEL: 'silent', TRACE_FEED_MODE: 'fixture', TRACE_FIXTURE_TICK_MS: '60000', ...env });

async function start(env: Record<string, string>, voiceFetch?: typeof fetch) {
  const { app } = await buildApp(config(env), { startFeeds: false, engineGate: new EngineGate(500, 1000, () => 0), ...(voiceFetch ? { voiceFetch } : {}) });
  const s = await app.inject({ method: 'POST', url: '/api/v1/session', headers: { origin: ORIGIN } });
  return { app, cookie: String(s.headers['set-cookie']).split(';')[0]! };
}

describe('voice', { timeout: 30_000 }, () => {
  it('without a key: status says browser voice and speech is not enabled', async () => {
    const { app, cookie } = await start({ FISH_AUDIO_API_KEY: '' });
    expect((await app.inject({ method: 'GET', url: '/api/v1/voice/status', headers: { cookie } })).json().tts).toBe('browser');
    const r = await app.inject({ method: 'GET', url: '/api/v1/voice/speech?text=hello', headers: { cookie } });
    expect(r.statusCode).toBe(422);
    await app.close();
  });

  it('with a key: streams Fish Audio mp3, sends the key only upstream, needs a session', async () => {
    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x44, 1, 2, 3]);
    const f = vi.fn(async () => new Response(mp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    const { app, cookie } = await start({ FISH_AUDIO_API_KEY: 'test-fish-key', FISH_AUDIO_VOICE_ID: 'voice1' }, f as unknown as typeof fetch);
    expect((await app.inject({ method: 'GET', url: '/api/v1/voice/speech?text=hi' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/voice/status', headers: { cookie } })).json().tts).toBe('fish_audio');
    const r = await app.inject({ method: 'GET', url: `/api/v1/voice/speech?text=${encodeURIComponent('Close is above SMA20.')}`, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('audio/mpeg');
    expect([...r.rawPayload]).toEqual([...mp3]);
    expect(r.body).not.toContain('test-fish-key');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.fish.audio/v1/tts');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-fish-key');
    expect((init.headers as Record<string, string>).model).toBe('s2.1-pro-free');
    expect(JSON.parse(String(init.body))).toMatchObject({ text: 'Close is above SMA20.', format: 'mp3', reference_id: 'voice1' });
    expect((await app.inject({ method: 'GET', url: `/api/v1/voice/speech?text=${'a'.repeat(401)}`, headers: { cookie } })).statusCode).toBe(400);
    await app.close();
  });

  it('an upstream refusal is a 503, not a leak of the provider body', async () => {
    const f = vi.fn(async () => new Response('{"message":"Insufficient API credit"}', { status: 402 }));
    const { app, cookie } = await start({ FISH_AUDIO_API_KEY: 'k' }, f as unknown as typeof fetch);
    const r = await app.inject({ method: 'GET', url: '/api/v1/voice/speech?text=hi', headers: { cookie } });
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toContain('Insufficient');
    await app.close();
  });
});
