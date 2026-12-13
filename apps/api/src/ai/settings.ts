import { AiSettingsUpdate, type AiKeySource, type AiModelInfo, type AiProvider, type AiSettingsView } from '@trace/contracts';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { ApiError, parseOr400 } from '../errors.ts';
import { nowIso } from '../ids.ts';
import { WindowBudget, type BudgetCharge } from './budget.ts';
import { keyHint, KeyVault } from './keyVault.ts';
import { providerAdapter, toProviderFailure } from './providers/index.ts';
import { failureToApiError } from './providers/errors.ts';

export interface ResolvedAi {
  provider: AiProvider;
  model: string;
  apiKey: string;
  keySource: AiKeySource;
}

interface SettingsRow {
  provider: AiProvider;
  model: string;
  key_source: AiKeySource;
  updated_at: string;
}
interface KeyRow {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  key_hint: string;
  live: number;
}

const aad = (owner: string, provider: AiProvider) => `${owner}:${provider}`;

/**
 * Default: agent turns and connection tests allowed per hour on each operator-shared key, across all sessions (a turn
 * counts once, however many model steps it takes). The config's ai.serverCallsPerHour replaces it when present.
 */
export const SERVER_KEY_CALLS_PER_HOUR = 300;
/**
 * Default: agent turns and connection tests per hour on the operator-shared keys from one client IP, across all of its
 * sessions. Sessions are free to open, so without this one visitor could spend the whole shared budget and leave every
 * other visitor with 429. The config's ai.serverCallsPerIpPerHour replaces it when present.
 */
export const SERVER_KEY_CALLS_PER_IP_PER_HOUR = 60;
let serverLimitOverride: number | null = null;
let serverIpLimitOverride: number | null = null;

/** Test seam: change the shared-key hourly cap. Pass null to restore the default. */
export function setServerKeyLimitForTests(limit: number | null): void {
  serverLimitOverride = limit;
}

/** Test seam: change the per-IP shared-key hourly cap. Pass null to restore the default. */
export function setServerKeyIpLimitForTests(limit: number | null): void {
  serverIpLimitOverride = limit;
}

/**
 * An operator-set hourly cap from the config (TRACE_AI_SERVER_CALLS_PER_HOUR / TRACE_AI_SERVER_CALLS_PER_IP_PER_HOUR),
 * or null when the config does not carry one. Read without assuming the field exists, so this module works with a
 * config that predates the setting. A cap of 0 refuses every shared-key call.
 */
function configuredLimit(ai: object | undefined, field: 'serverCallsPerHour' | 'serverCallsPerIpPerHour'): number | null {
  if (!ai || !(field in ai)) return null;
  const v: unknown = (ai as Record<typeof field, unknown>)[field];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

/** The hourly cap of each operator-shared key: test override, then the config, then SERVER_KEY_CALLS_PER_HOUR. */
export function serverKeyLimit(config?: Pick<Config, 'ai'>): number {
  return serverLimitOverride ?? configuredLimit(config?.ai, 'serverCallsPerHour') ?? SERVER_KEY_CALLS_PER_HOUR;
}

/** The per-IP shared-key cap: test override, then the config, then SERVER_KEY_CALLS_PER_IP_PER_HOUR. */
export function serverKeyIpLimit(config?: Pick<Config, 'ai'>): number {
  return serverIpLimitOverride ?? configuredLimit(config?.ai, 'serverCallsPerIpPerHour') ?? SERVER_KEY_CALLS_PER_IP_PER_HOUR;
}

/** How long a live model list fetched with a shared key is trusted. */
const SERVER_MODELS_TTL_MS = 60 * 60_000;
/** How long a failed model listing is remembered, so a provider outage is not retried by every request. */
const SERVER_MODELS_FAILURE_TTL_MS = 60_000;
const SERVER_MODELS_TIMEOUT_MS = 15_000;
const HOUR_MS = 60 * 60_000;
/** Stored keys whose session has expired or was revoked are deleted at startup and then hourly. */
const PURGE_INTERVAL_MS = 60 * 60_000;

/** Per-session AI provider choice and encrypted bring-your-own keys. Keys never leave the server. */
export class AiSettingsService {
  readonly vault: KeyVault;
  /** Hourly budget of each operator-shared key (keyed `server:<provider>`), shared by every session. */
  readonly serverBudget = new WindowBudget(HOUR_MS, 16);
  /** Hourly shared-key budget of each client IP (keyed `ip:<address>`), across all providers and sessions. */
  readonly serverIpBudget = new WindowBudget(HOUR_MS);
  private readonly serverModelCache = new Map<AiProvider, { models: AiModelInfo[]; at: number } | { error: ApiError; at: number }>();
  private readonly serverModelFetches = new Map<AiProvider, Promise<AiModelInfo[]>>();
  private purgeTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
  ) {
    this.vault = new KeyVault(config.sessionSecret);
    this.purgeExpiredKeys();
    this.purgeTimer = setInterval(() => this.purgeExpiredKeys(), PURGE_INTERVAL_MS);
    this.purgeTimer.unref();
  }

  /** Stops the hourly purge (on server close). */
  stop(): void {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.purgeTimer = null;
  }

  /**
   * Deletes every stored provider key whose owning session has expired or was revoked. After that the person can no
   * longer reach DELETE /ai/settings, so the server must forget the key for them. Returns the number of keys removed.
   */
  purgeExpiredKeys(now = nowIso()): number {
    try {
      return this.db
        .prepare(
          `DELETE FROM ai_keys WHERE NOT EXISTS (
             SELECT 1 FROM sessions s WHERE s.id = ai_keys.owner_session_id AND s.expires_at > ? AND s.revoked_at IS NULL)`,
        )
        .run(now).changes;
    } catch {
      // A closed or not yet migrated database: the next run (or the next read) purges.
      return 0;
    }
  }

  serverProviders() {
    return (Object.entries(this.config.ai.serverKeys) as Array<[AiProvider, { apiKey: string; model: string | null }]>).map(([provider, v]) => ({
      provider,
      defaultModel: v.model,
    }));
  }

  view(owner: string): AiSettingsView {
    const row = this.db.prepare('SELECT provider, model, key_source, updated_at FROM ai_settings WHERE owner_session_id = ?').get(owner) as SettingsRow | undefined;
    const serverProviders = this.serverProviders();
    if (!row) {
      const def = this.config.ai.defaultProvider;
      const shared = def ? serverProviders.find((p) => p.provider === def) : serverProviders[0];
      return {
        provider: shared?.provider ?? null,
        model: shared?.defaultModel ?? null,
        keySource: shared ? 'server' : 'none',
        keyHint: null,
        serverProviders,
        updatedAt: null,
      };
    }
    const key = row.key_source === 'own' ? this.keyRow(owner, row.provider) : undefined;
    // A choice that can no longer be used (key removed, or the operator withdrew the shared key) reads as "none".
    const usable = row.key_source === 'own' ? key !== undefined : this.config.ai.serverKeys[row.provider] !== undefined;
    return {
      provider: row.provider,
      model: row.model,
      keySource: usable ? row.key_source : 'none',
      keyHint: key?.key_hint ?? null,
      serverProviders,
      updatedAt: row.updated_at,
    };
  }

  async update(owner: string, body: unknown): Promise<AiSettingsView> {
    const req = parseOr400(AiSettingsUpdate, body);
    if (req.keySource === 'server') {
      await this.assertServerModel(req.provider, req.model);
    } else if (req.apiKey) {
      this.storeKey(owner, req.provider, req.apiKey);
    } else if (!this.keyRow(owner, req.provider)) {
      throw new ApiError('INVALID_REQUEST', 'Paste an API key for this provider.', { details: [{ field: 'apiKey', reason: 'Required: no key is stored for this provider yet.' }] });
    }
    this.db
      .prepare(
        `INSERT INTO ai_settings(owner_session_id, provider, model, key_source, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_session_id) DO UPDATE SET provider = excluded.provider, model = excluded.model, key_source = excluded.key_source, updated_at = excluded.updated_at`,
      )
      .run(owner, req.provider, req.model, req.keySource, nowIso());
    return this.view(owner);
  }

  /** Forgets every stored key and the provider choice for this session. */
  clear(owner: string): AiSettingsView {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM ai_keys WHERE owner_session_id = ?').run(owner);
      this.db.prepare('DELETE FROM ai_settings WHERE owner_session_id = ?').run(owner);
    })();
    return this.view(owner);
  }

  /**
   * The live, filtered model list for an operator-shared key, fetched once per hour per provider (listing is not
   * repeated for every visitor). Concurrent callers share one fetch, and a failure is remembered for a minute, so a
   * slow or failing provider costs one listing per minute rather than one per request. Provider failures surface as
   * the usual AI errors.
   */
  async serverModels(provider: AiProvider): Promise<AiModelInfo[]> {
    const shared = this.config.ai.serverKeys[provider];
    if (!shared) throw new ApiError('AI_NOT_CONFIGURED', `This server has no shared ${provider} key. Add your own key in Settings.`);
    const hit = this.serverModelCache.get(provider);
    const age = hit ? Date.now() - hit.at : Number.POSITIVE_INFINITY;
    if (hit && 'models' in hit && age < SERVER_MODELS_TTL_MS) return hit.models;
    if (hit && 'error' in hit && age < SERVER_MODELS_FAILURE_TTL_MS) throw hit.error;
    let fetching = this.serverModelFetches.get(provider);
    if (!fetching) {
      fetching = this.fetchServerModels(provider, shared.apiKey);
      this.serverModelFetches.set(provider, fetching);
      const done = () => {
        if (this.serverModelFetches.get(provider) === fetching) this.serverModelFetches.delete(provider);
      };
      fetching.then(done, done);
    }
    return fetching;
  }

  private async fetchServerModels(provider: AiProvider, apiKey: string): Promise<AiModelInfo[]> {
    try {
      const models = await providerAdapter(provider).listModels(apiKey, { timeoutMs: SERVER_MODELS_TIMEOUT_MS, signal: AbortSignal.timeout(SERVER_MODELS_TIMEOUT_MS) });
      this.serverModelCache.set(provider, { models, at: Date.now() });
      return models;
    } catch (err) {
      const error = failureToApiError(toProviderFailure(err, { provider, apiKey, timeoutSeconds: SERVER_MODELS_TIMEOUT_MS / 1000 }));
      this.serverModelCache.set(provider, { error, at: Date.now() });
      throw error;
    }
  }

  /**
   * The budgets one provider call on an operator-shared key is charged to, most specific first: the caller's IP, then
   * the key's global hourly cap. Use with chargeAll (all or none) together with any per-session budget.
   */
  serverCharges(provider: AiProvider, clientIp: string | undefined): BudgetCharge[] {
    const charges: BudgetCharge[] = [];
    if (clientIp) charges.push({ budget: this.serverIpBudget, key: `ip:${clientIp}`, limit: serverKeyIpLimit(this.config) });
    charges.push({ budget: this.serverBudget, key: `server:${provider}`, limit: serverKeyLimit(this.config) });
    return charges;
  }

  /** The 429 for a shared-key charge that chargeAll refused (per IP or global). */
  sharedKeyRefusal(refused: BudgetCharge, provider: AiProvider): ApiError {
    const retryAfterSeconds = Math.max(30, refused.budget.retryAfterSeconds(refused.key));
    const message =
      refused.budget === this.serverIpBudget
        ? `Your network reached its limit of ${refused.limit} calls per hour on the shared AI keys. Try later, or add your own key in Settings.`
        : `The shared ${provider} key reached its hourly limit for all visitors. Try later, or add your own key in Settings.`;
    return new ApiError('RATE_LIMITED', message, { retryAfterSeconds });
  }

  /**
   * An operator-shared key may only run the operator's configured model or a model from that key's live model list
   * (chat and tool capable). Anything else is refused, so a visitor cannot point the shared key at an arbitrary model.
   */
  async assertServerModel(provider: AiProvider, model: string): Promise<void> {
    const shared = this.config.ai.serverKeys[provider];
    if (!shared) {
      throw new ApiError('AI_NOT_CONFIGURED', `This server has no shared ${provider} key. Paste your own key instead.`, {
        details: [{ field: 'keySource', reason: 'No server key for this provider.' }],
      });
    }
    if (shared.model && model === shared.model) return;
    let listed: AiModelInfo[] = [];
    try {
      listed = await this.serverModels(provider);
    } catch {
      // The live list is unavailable: only the operator's configured model is allowed.
    }
    if (listed.some((m) => m.id === model)) return;
    throw new ApiError('UNSUPPORTED_OPERATION', `The shared ${provider} key cannot run this model. Choose one from the list, or use your own key.`, {
      details: [{ field: 'model', reason: shared.model ? `Not offered with the shared key (default: ${shared.model}).` : 'Not offered with the shared key.' }],
    });
  }

  /**
   * The key and model an agent turn or model listing should use. `override` lets the settings page try a key the
   * person just typed (for listing models or testing) without storing it first. A shared-key model is checked by the
   * caller with assertServerModel before any provider call.
   */
  resolve(owner: string, override?: { provider: AiProvider; keySource?: AiKeySource; apiKey?: string; model?: string }): ResolvedAi {
    const view = this.view(owner);
    const provider = override?.provider ?? view.provider;
    if (!provider) throw new ApiError('AI_NOT_CONFIGURED', 'Choose an AI provider and add an API key in Settings first.');
    const keySource: AiKeySource = override?.apiKey ? 'own' : (override?.keySource ?? (view.keySource === 'none' ? 'own' : view.keySource));
    const model = override?.model ?? (provider === view.provider ? view.model : null) ?? this.config.ai.serverKeys[provider]?.model ?? '';

    if (override?.apiKey) return { provider, model, apiKey: override.apiKey, keySource: 'own' };
    if (keySource === 'server') {
      const shared = this.config.ai.serverKeys[provider];
      if (!shared) throw new ApiError('AI_NOT_CONFIGURED', `This server has no shared ${provider} key. Add your own key in Settings.`);
      return { provider, model, apiKey: shared.apiKey, keySource: 'server' };
    }
    const row = this.keyRow(owner, provider);
    const apiKey = row ? this.vault.open(row, aad(owner, provider)) : null;
    if (!apiKey) {
      throw new ApiError('AI_NOT_CONFIGURED', row ? 'The stored key can no longer be read (the server was reconfigured). Paste it again in Settings.' : 'Add an API key in Settings first.');
    }
    return { provider, model, apiKey, keySource: 'own' };
  }

  /** A stored key, only while its session is live; reading a key of an expired or revoked session deletes it. */
  private keyRow(owner: string, provider: AiProvider): KeyRow | undefined {
    const row = this.db
      .prepare(
        `SELECT k.ciphertext, k.iv, k.tag, k.key_hint,
                EXISTS (SELECT 1 FROM sessions s WHERE s.id = k.owner_session_id AND s.expires_at > ? AND s.revoked_at IS NULL) AS live
           FROM ai_keys k WHERE k.owner_session_id = ? AND k.provider = ?`,
      )
      .get(nowIso(), owner, provider) as KeyRow | undefined;
    if (row && !row.live) {
      this.db.prepare('DELETE FROM ai_keys WHERE owner_session_id = ?').run(owner);
      return undefined;
    }
    return row;
  }

  private storeKey(owner: string, provider: AiProvider, apiKey: string) {
    const sealed = this.vault.seal(apiKey, aad(owner, provider));
    this.db
      .prepare(
        `INSERT INTO ai_keys(owner_session_id, provider, ciphertext, iv, tag, key_hint, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_session_id, provider) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, tag = excluded.tag, key_hint = excluded.key_hint, created_at = excluded.created_at`,
      )
      .run(owner, provider, sealed.ciphertext, sealed.iv, sealed.tag, keyHint(apiKey), nowIso());
  }
}
