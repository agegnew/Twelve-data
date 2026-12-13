// Provider metadata for the AI settings UI. Key-console URLs were checked against each provider's own docs on 2026-12-12.
import { AI_PROVIDER_LABEL, type AiProvider } from '@trace/contracts';

export const PROVIDER_ORDER: readonly AiProvider[] = ['gemini', 'anthropic', 'openai'];

export interface ProviderInfo {
  label: string;
  /** Compact name for chips ("Gemini · <model>"). */
  short: string;
  /** Neutral one-letter tile instead of a trademark logo. */
  monogram: string;
  keyUrl: string;
  keyConsole: string;
}

export const PROVIDER_INFO: Record<AiProvider, ProviderInfo> = {
  gemini: {
    label: AI_PROVIDER_LABEL.gemini,
    short: 'Gemini',
    monogram: 'G',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyConsole: 'Google AI Studio',
  },
  anthropic: {
    label: AI_PROVIDER_LABEL.anthropic,
    short: 'Claude',
    monogram: 'C',
    keyUrl: 'https://platform.claude.com/keys/api-keys',
    keyConsole: 'Claude Console',
  },
  openai: {
    label: AI_PROVIDER_LABEL.openai,
    short: 'OpenAI',
    monogram: 'O',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyConsole: 'OpenAI Platform',
  },
};

export function fmtLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}
