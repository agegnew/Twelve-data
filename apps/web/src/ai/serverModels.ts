// Which models an operator-shared ("server") AI key may run. Pure, so the rule is unit-tested without the settings UI.
import type { AiModelInfo } from '@trace/contracts';

/**
 * The models an operator-shared key may run: the operator's configured default plus the list the server serves for
 * that key (POST /ai/models with keySource 'server'). The server refuses any other model, so nothing else is offered.
 */
export function serverModelChoices(list: readonly AiModelInfo[] | null, defaultModel: string | null): AiModelInfo[] {
  const out = [...(list ?? [])];
  if (defaultModel && !out.some((m) => m.id === defaultModel)) out.unshift({ id: defaultModel, label: defaultModel, recommended: false });
  return out;
}

/** Keeps an allowed current model, else the operator's default, else the provider's recommendation, else the first. */
export function pickServerModel(current: string, choices: readonly AiModelInfo[], defaultModel: string | null): string {
  if (current && choices.some((m) => m.id === current)) return current;
  if (defaultModel && choices.some((m) => m.id === defaultModel)) return defaultModel;
  return (choices.find((m) => m.recommended) ?? choices[0])?.id ?? '';
}
