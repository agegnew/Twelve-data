import type { AiModelInfo, AiProvider } from '@trace/contracts';

/**
 * Preferred defaults, in order. "Recommended" is only ever set on an id the live list for this key actually contains,
 * so a stale preference can never preselect a model the person cannot use.
 */
const PREFERENCES: Record<AiProvider, readonly string[]> = {
  gemini: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
  openai: ['gpt-6.1-terra', 'gpt-6-luna'],
  anthropic: ['claude-opus-5-5'],
};

export interface ListedModel {
  id: string;
  label: string;
}

/** Dedupes, marks the recommended entry and moves it to the top. Anthropic falls back to the newest listed model. */
export function finalizeModels(provider: AiProvider, listed: readonly ListedModel[]): AiModelInfo[] {
  const seen = new Set<string>();
  const models: AiModelInfo[] = [];
  for (const m of listed) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    models.push({ id: m.id, label: m.label, recommended: false });
  }
  let pick = PREFERENCES[provider].find((id) => seen.has(id));
  // Anthropic lists newest first, so the first active entry is the newest model.
  if (!pick && provider === 'anthropic') pick = models[0]?.id;
  if (!pick) return models;
  const chosen = models.find((m) => m.id === pick)!;
  chosen.recommended = true;
  return [chosen, ...models.filter((m) => m !== chosen)];
}

/** "gpt-6.1-terra" -> "GPT-6.1 Terra"; "gpt-6-luna-2026-05-01" -> "GPT-6 Luna (2026-05-01)"; "o4-mini" -> "o4 Mini". */
export function openAiLabel(id: string): string {
  const dated = /^(.*?)-(\d{4}-\d{2}-\d{2})$/.exec(id);
  const base = dated ? dated[1]! : id;
  const parts = base.split('-');
  let head: string;
  let rest: string[];
  if (parts[0] === 'gpt' && parts.length > 1) {
    head = `GPT-${parts[1]}`;
    rest = parts.slice(2);
  } else {
    head = parts[0] ?? id;
    rest = parts.slice(1);
  }
  const words = rest.map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w));
  const label = [head, ...words].join(' ');
  return dated ? `${label} (${dated[2]})` : label;
}
