import type { AiProvider } from '@trace/contracts';
import { anthropicAdapter, anthropicErrorInfo } from './anthropic.ts';
import { classifyProviderError, ProviderFailure, type FailureContext, type ProviderErrorInfo } from './errors.ts';
import { geminiAdapter, geminiErrorInfo } from './gemini.ts';
import { openAiAdapter, openAiErrorInfo } from './openai.ts';
import type { ProviderAdapter } from './types.ts';

const BUILTIN: Record<AiProvider, ProviderAdapter> = { openai: openAiAdapter, gemini: geminiAdapter, anthropic: anthropicAdapter };
const ERROR_INFO: Record<AiProvider, (err: unknown) => ProviderErrorInfo> = { openai: openAiErrorInfo, gemini: geminiErrorInfo, anthropic: anthropicErrorInfo };

let override: ((provider: AiProvider) => ProviderAdapter) | null = null;

export function providerAdapter(provider: AiProvider): ProviderAdapter {
  return override ? override(provider) : BUILTIN[provider];
}

/** Test seam: route every provider call to a fake adapter. Pass null to restore the real SDK adapters. */
export function setProviderAdapterFactory(factory: ((provider: AiProvider) => ProviderAdapter) | null): void {
  override = factory;
}

/** Any error thrown by an adapter call becomes a ProviderFailure with a user-facing, key-free message. */
export function toProviderFailure(err: unknown, ctx: FailureContext): ProviderFailure {
  if (err instanceof ProviderFailure) return err;
  return classifyProviderError(ERROR_INFO[ctx.provider](err), ctx);
}

export { ProviderFailure } from './errors.ts';
export type { ProviderAdapter } from './types.ts';
