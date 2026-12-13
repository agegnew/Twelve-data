// The session's AI settings, shared by the header gear, the Ask Trace panel and the settings page.
import type { AiProvider, AiSettingsView } from '@trace/contracts';
import { create } from 'zustand';
import { aiApi, problemOf } from './aiApi.ts';

interface AiSettingsState {
  /** unavailable: the AI routes are not deployed or not enabled on this server. */
  phase: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';
  settings: AiSettingsView | null;
  message: string | null;
}

export const useAiSettings = create<AiSettingsState>(() => ({ phase: 'idle', settings: null, message: null }));

const set = useAiSettings.setState;
const get = useAiSettings.getState;
let inflight: Promise<void> | null = null;

/** Loads the settings once per page unless forced. Safe to call from many components. */
export function loadAiSettings(opts: { force?: boolean } = {}): Promise<void> {
  if (inflight) return inflight;
  if (!opts.force && get().phase === 'ready') return Promise.resolve();
  if (get().phase !== 'ready') set({ phase: 'loading', message: null });
  inflight = (async () => {
    try {
      const res = await aiApi.settings();
      set({ phase: 'ready', settings: res.settings, message: null });
    } catch (err) {
      const p = problemOf(err, 'The AI analyst is not available on this server yet.');
      const unavailable = p.code === 'NOT_DEPLOYED' || p.code === 'FEATURE_NOT_ENABLED';
      set({ phase: unavailable ? 'unavailable' : 'error', message: p.message });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export function setAiSettings(settings: AiSettingsView): void {
  set({ phase: 'ready', settings, message: null });
}

/** True when an agent turn can run: a provider, a model and a usable key source. */
export function isConfigured(s: AiSettingsView | null | undefined): s is AiSettingsView & { provider: AiProvider; model: string } {
  return !!s && s.provider !== null && s.keySource !== 'none' && !!s.model;
}
