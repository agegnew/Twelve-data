// Per-process memory of request parameters a model rejected (OpenAI reasoning effort, Gemini thinking level).
// Capabilities belong to the model, not the key, so after one rejection every later conversation with that model
// omits the parameter instead of paying a failed round trip on every turn.
import type { AiProvider } from '@trace/contracts';

/** A request option tier a model may reject, e.g. 'reasoning' (effort low) or 'thinking:minimal'. */
export type OptionalParam = string;

const rejected = new Set<string>();
const keyOf = (provider: AiProvider, model: string, param: OptionalParam) => `${provider}\u0000${model}\u0000${param}`;

/** Whether the parameter may be sent to this model (true until the model has rejected it once). */
export function paramSupported(provider: AiProvider, model: string, param: OptionalParam): boolean {
  return !rejected.has(keyOf(provider, model, param));
}

export function markParamRejected(provider: AiProvider, model: string, param: OptionalParam): void {
  if (rejected.size > 1_000) rejected.clear();
  rejected.add(keyOf(provider, model, param));
}

/** Test seam: forget every remembered rejection. */
export function resetParamSupportForTests(): void {
  rejected.clear();
}
