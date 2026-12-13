import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { type IntervalId, isSupportedInterval, SUPPORTED_INTERVALS } from './market/intervals.ts';

const MAX_LIVE_SYMBOLS = 12;

function parseIntervals(raw: string): IntervalId[] {
  const out: IntervalId[] = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!isSupportedInterval(part)) throw new Error(`Invalid configuration: TRACE_INTERVALS entry "${part}" must be one of ${SUPPORTED_INTERVALS.join(', ')}`);
    if (!out.includes(part)) out.push(part);
  }
  if (out.length === 0) throw new Error('Invalid configuration: TRACE_INTERVALS must list at least one interval');
  return out;
}

function parseSymbols(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9./:-]{0,31}$/.test(part)) throw new Error(`Invalid configuration: TRACE_LIVE_SYMBOLS entry "${part}" is not a symbol`);
    if (!out.some((s) => s.toUpperCase() === part.toUpperCase())) out.push(part);
  }
  if (out.length > MAX_LIVE_SYMBOLS) throw new Error(`Invalid configuration: TRACE_LIVE_SYMBOLS lists more than ${MAX_LIVE_SYMBOLS} symbols`);
  return out;
}

const FeedSource = z.enum(['fixture', 'live']);

const Env = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  TRACE_HOST: z.string().default('127.0.0.1'),
  TRACE_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TRACE_PUBLIC_ORIGIN: z.string().url().default('http://localhost:5173'),
  TRACE_EXTRA_ORIGINS: z.string().default(''),
  TRACE_DATABASE_PATH: z.string().default('./data/trace.sqlite'),
  TRACE_SESSION_SECRET: z.string().default(''),
  TRACE_FEED_MODE: z.string().default('fixture'),
  TRACE_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRACE_ENABLE_MCP: z.string().default('false'),
  TRACE_TRUST_PROXY: z.string().default('false'),
  TRACE_WEB_DIST: z.string().default(''),
  /** Curated Twelve Data symbols (the only ones Trace streams). The first one at TRACE_LIVE_INTERVAL is the default series. */
  TRACE_LIVE_SYMBOLS: z.string().default('BTC/USD,ETH/USD,EUR/USD,GBP/USD,AAPL,MSFT,SPY'),
  TRACE_LIVE_INTERVAL: z.string().default('1min'),
  /** Intervals offered for every curated symbol. */
  TRACE_INTERVALS: z.string().default('1min,5min,15min,1h,1day'),
  TRACE_POLL_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  /** 'binance': real-time public exchange trades for crypto pairs while the Twelve Data stream is unavailable. */
  TRACE_CRYPTO_TRADES: z.enum(['', 'off', 'binance']).default(''),
  /** Twelve Data credit budget (free Basic plan: 8 per minute, 800 per UTC day; 0 per day = no daily cap). */
  TRACE_TD_CREDITS_PER_MIN: z.coerce.number().int().min(1).max(100_000).default(8),
  TRACE_TD_CREDITS_PER_DAY: z.coerce.number().int().min(0).max(100_000_000).default(800),
  TRACE_FIXTURE_TICK_MS: z.coerce.number().int().min(100).max(60000).default(1000),
  /** Synthetic stress series tick rate while watched (0 disables the stress series). */
  TRACE_STRESS_TICKS_PER_SEC: z.coerce.number().int().min(0).max(5000).default(1000),
  TWELVE_DATA_API_KEY: z.string().default(''),
  GEMINI_API_KEY: z.string().default(''),
  GEMINI_MODEL: z.string().default(''),
  ANTHROPIC_API_KEY: z.string().default(''),
  ANTHROPIC_MODEL: z.string().default(''),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default(''),
  /** Which server-shared provider a session uses before choosing its own (gemini | anthropic | openai). */
  TRACE_AI_DEFAULT_PROVIDER: z.string().default(''),
  /** Agent turns per session per hour (protects server-shared keys). */
  TRACE_AI_TURNS_PER_HOUR: z.coerce.number().int().min(1).max(1000).default(60),
  /** Agent turns and connection tests per hour on each operator-shared key, across all sessions (0 refuses all). */
  // A blank line in trace.env means 'use the default', never 0 (0 would refuse every shared-key call).
  TRACE_AI_SERVER_CALLS_PER_HOUR: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(1_000_000).default(300)),
  /** The same, from one client address across all of its sessions (0 refuses all). */
  // A blank line in trace.env means 'use the default', never 0 (0 would refuse every shared-key call).
  TRACE_AI_SERVER_CALLS_PER_IP_PER_HOUR: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(1_000_000).default(60)),
  /** Ceiling for the SQLite file plus WAL, in MiB; past it new snapshots and evaluations are refused (reads go on). */
  TRACE_MAX_DB_MB: z.coerce.number().int().min(1).max(1_048_576).default(1024),
  /** Voice replies (Fish Audio text-to-speech). Empty key: the browser's own voice is used instead. */
  FISH_AUDIO_API_KEY: z.string().default(''),
  /** Fish Audio model header; s2.1-pro-free needs no paid API credit. */
  FISH_AUDIO_MODEL: z.preprocess((v) => (v === '' ? undefined : v), z.string().default('s2.1-pro-free')),
  /** Fish Audio voice (reference_id). Default: "Sarah", a young conversational English female voice; one voice for every reply. */
  FISH_AUDIO_VOICE_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().default('933563129e564b19a115bedd57b7406a')),
  /** Spoken replies per hour from one client address (0 turns Fish Audio off). */
  TRACE_VOICE_PER_IP_PER_HOUR: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(100_000).default(240)),
  /** Phone calls (Twilio): alert and reminder calls. All three must be set, or phone calls stay off. */
  TWILIO_ACCOUNT_SID: z.string().default(''),
  TWILIO_AUTH_TOKEN: z.string().default(''),
  /** The Twilio number calls come from, in international form (+1…). */
  TWILIO_FROM_NUMBER: z.string().default(''),
  /** Calls per day across everyone (protects the account's minutes; 0 turns calls off). */
  TRACE_PHONE_CALLS_PER_DAY: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(10_000).default(20)),
});

export interface Config {
  env: 'development' | 'production' | 'test';
  host: string;
  port: number;
  publicOrigin: string;
  allowedOrigins: Set<string>;
  databasePath: string;
  /** Database file plus WAL size at which new snapshots and evaluations are refused. */
  maxDatabaseBytes: number;
  feedSources: Set<'fixture' | 'live'>;
  logLevel: string;
  trustProxy: boolean;
  webDist: string | null;
  liveSymbols: string[];
  /** Interval of the default live series (first curated symbol). */
  liveInterval: IntervalId;
  intervals: IntervalId[];
  pollSeconds: number;
  cryptoTrades: boolean;
  tdCreditsPerMinute: number;
  /** 0 = the plan has no daily cap. */
  tdCreditsPerDay: number;
  fixtureTickMs: number;
  stressTicksPerSec: number;
  twelveDataApiKey: string;
  secureCookies: boolean;
  version: string;
  sessionSecret: string;
  /** Operator-supplied provider keys shared by all sessions (optional). Never sent to browsers. */
  ai: {
    serverKeys: Partial<Record<'gemini' | 'anthropic' | 'openai', { apiKey: string; model: string | null }>>;
    defaultProvider: 'gemini' | 'anthropic' | 'openai' | null;
    turnsPerHour: number;
    /** TRACE_AI_SERVER_CALLS_PER_HOUR: calls per hour on each operator-shared key, all sessions together. */
    serverCallsPerHour: number;
    /** TRACE_AI_SERVER_CALLS_PER_IP_PER_HOUR: calls per hour on the operator-shared keys from one client address. */
    serverCallsPerIpPerHour: number;
  };
  /** Server-side text-to-speech for voice mode. The key never reaches browsers. */
  voice: { apiKey: string; model: string; voiceId: string | null; perIpPerHour: number };
  /** Phone calls through Twilio (phone/). The auth token never reaches browsers. */
  phone: { accountSid: string; authToken: string; from: string; callsPerDay: number };
}

export const APP_VERSION = '0.1.0';

/** Loads and validates configuration once at startup; an invalid value stops the process with a clear message. */
export function loadConfig(overrides: Partial<Record<string, string>> = {}): Config {
  // `npm start` runs in the repo root; `npm run dev` runs the API inside apps/api, so look two folders up as well.
  const rootEnv = [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')].find((p) => existsSync(p)) ?? '';
  if (Object.keys(overrides).length === 0 && rootEnv && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(rootEnv);
  }
  const parsed = Env.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  const sources = new Set<'fixture' | 'live'>();
  for (const part of e.TRACE_FEED_MODE.split(',').map((s) => s.trim()).filter(Boolean)) {
    const s = FeedSource.safeParse(part);
    if (!s.success) throw new Error(`Invalid configuration: TRACE_FEED_MODE entry "${part}" must be fixture or live`);
    sources.add(s.data);
  }
  if (sources.size === 0) sources.add('fixture');
  if (e.NODE_ENV === 'production' && e.TRACE_SESSION_SECRET.length < 32) {
    throw new Error('Invalid configuration: TRACE_SESSION_SECRET must be at least 32 characters in production');
  }
  const intervals = parseIntervals(e.TRACE_INTERVALS);
  const liveInterval = e.TRACE_LIVE_INTERVAL.trim();
  if (!isSupportedInterval(liveInterval) || !intervals.includes(liveInterval)) {
    throw new Error(`Invalid configuration: TRACE_LIVE_INTERVAL "${liveInterval}" must be one of TRACE_INTERVALS (${intervals.join(', ')})`);
  }
  const extra = e.TRACE_EXTRA_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  const publicOrigin = new URL(e.TRACE_PUBLIC_ORIGIN).origin;
  let webDist: string | null = e.TRACE_WEB_DIST || null;
  if (!webDist) {
    const guess = resolve(process.cwd(), 'apps/web/dist');
    webDist = existsSync(resolve(guess, 'index.html')) ? guess : null;
  }
  return {
    env: e.NODE_ENV,
    host: e.TRACE_HOST,
    port: e.TRACE_PORT,
    publicOrigin,
    allowedOrigins: new Set([publicOrigin, ...extra.map((o) => new URL(o).origin)]),
    databasePath: e.TRACE_DATABASE_PATH,
    maxDatabaseBytes: e.TRACE_MAX_DB_MB * 1024 * 1024,
    feedSources: sources,
    logLevel: e.TRACE_LOG_LEVEL,
    trustProxy: e.TRACE_TRUST_PROXY === 'true' || e.TRACE_TRUST_PROXY === '1',
    webDist,
    liveSymbols: parseSymbols(e.TRACE_LIVE_SYMBOLS),
    liveInterval,
    intervals,
    pollSeconds: e.TRACE_POLL_SECONDS,
    cryptoTrades: e.TRACE_CRYPTO_TRADES === 'binance',
    tdCreditsPerMinute: e.TRACE_TD_CREDITS_PER_MIN,
    tdCreditsPerDay: e.TRACE_TD_CREDITS_PER_DAY,
    fixtureTickMs: e.TRACE_FIXTURE_TICK_MS,
    stressTicksPerSec: e.TRACE_STRESS_TICKS_PER_SEC,
    twelveDataApiKey: e.TWELVE_DATA_API_KEY,
    secureCookies: publicOrigin.startsWith('https://'),
    version: APP_VERSION,
    sessionSecret: e.TRACE_SESSION_SECRET,
    ai: {
      serverKeys: Object.fromEntries(
        (
          [
            ['gemini', e.GEMINI_API_KEY, e.GEMINI_MODEL],
            ['anthropic', e.ANTHROPIC_API_KEY, e.ANTHROPIC_MODEL],
            ['openai', e.OPENAI_API_KEY, e.OPENAI_MODEL],
          ] as const
        )
          .filter(([, key]) => key.trim().length > 0)
          .map(([p, key, model]) => [p, { apiKey: key.trim(), model: model.trim() || null }]),
      ),
      defaultProvider: (['gemini', 'anthropic', 'openai'] as const).find((p) => p === e.TRACE_AI_DEFAULT_PROVIDER) ?? null,
      turnsPerHour: e.TRACE_AI_TURNS_PER_HOUR,
      serverCallsPerHour: e.TRACE_AI_SERVER_CALLS_PER_HOUR,
      serverCallsPerIpPerHour: e.TRACE_AI_SERVER_CALLS_PER_IP_PER_HOUR,
    },
    voice: {
      apiKey: e.FISH_AUDIO_API_KEY.trim(),
      model: e.FISH_AUDIO_MODEL.trim(),
      voiceId: e.FISH_AUDIO_VOICE_ID.trim() || null,
      perIpPerHour: e.TRACE_VOICE_PER_IP_PER_HOUR,
    },
    phone: {
      accountSid: e.TWILIO_ACCOUNT_SID.trim(),
      authToken: e.TWILIO_AUTH_TOKEN.trim(),
      from: e.TWILIO_FROM_NUMBER.replace(/[\s()-]/g, ''),
      callsPerDay: e.TRACE_PHONE_CALLS_PER_DAY,
    },
  };
}
