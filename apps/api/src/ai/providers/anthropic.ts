// Anthropic adapter: manual tool loop on the Messages API. Current models reject forced tool_choice, so turns use
// auto (or none for the final text step); no sampling parameters and no assistant prefill are sent.
import Anthropic, { APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import type { BetaContentBlock, BetaMessage, BetaMessageParam, BetaTool, BetaToolResultBlockParam, BetaToolUseBlock, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { finalizeModels, type ListedModel } from './catalog.ts';
import { genericErrorInfo, retryAfterFromHeaders, type ProviderErrorInfo } from './errors.ts';
import { toolParameters } from './schema.ts';
import { PING_TOOL, requireKey, type CallOptions, type Conversation, type ConversationInit, type ProviderAdapter, type StepRequest, type StepResult, type ToolResult, type ToolSpec } from './types.ts';

const BASE_URL = 'https://api.anthropic.com';
const MAX_TOKENS = 4_000;
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const CAPABILITY_TTL_MS = 60 * 60_000;

/** Models with server-side fallback on refusal (a declined request is retried on Anthropic's recommended model). */
function usesServerFallback(model: string): boolean {
  return model === 'claude-opus-5-5' || model === 'claude-sonnet-5-5' || model.startsWith('claude-fable-');
}

function client(apiKey: string, timeoutMs: number, maxRetries: number): Anthropic {
  return new Anthropic({ apiKey: requireKey(apiKey), baseURL: BASE_URL, timeout: timeoutMs, maxRetries });
}

function tools(specs: ToolSpec[]): BetaTool[] {
  return specs.map((t) => ({ name: t.name, description: t.description, input_schema: { ...toolParameters(t, 'plain'), type: 'object' } }));
}

/** Whether `output_config.effort: 'low'` may be sent; capabilities do not depend on the key, so they are cached per model. */
const effortCache = new Map<string, { low: boolean; at: number }>();

async function supportsLowEffort(api: Anthropic, model: string, signal: AbortSignal): Promise<boolean> {
  const hit = effortCache.get(model);
  if (hit && Date.now() - hit.at < CAPABILITY_TTL_MS) return hit.low;
  let low = false;
  try {
    const info = await api.models.retrieve(model, {}, { signal });
    low = Boolean(info.capabilities?.effort.supported && info.capabilities.effort.low.supported);
  } catch {
    // Unknown capability: omit effort. A real key or model problem surfaces on the messages call itself.
    return false;
  }
  effortCache.set(model, { low, at: Date.now() });
  return low;
}

/**
 * Which blocks of an assistant turn may be sent back, and which tool_use blocks are live. After a server-side fallback,
 * thinking and client tool_use blocks from before the final `fallback` block are dropped (the fallback model never
 * ran them), the fallback block keeps its position, and everything after it is kept.
 */
export function replayableContent(content: readonly BetaContentBlock[]): { replay: BetaContentBlock[]; calls: BetaToolUseBlock[] } {
  let lastFallback = -1;
  content.forEach((b, i) => {
    if (b.type === 'fallback') lastFallback = i;
  });
  const replay = content.filter((b, i) => {
    if (i >= lastFallback) return true;
    const type: string = b.type;
    return type === 'text' || type === 'fallback';
  });
  const calls = content.slice(lastFallback + 1).filter((b): b is BetaToolUseBlock => b.type === 'tool_use');
  return { replay, calls };
}

function textOf(blocks: readonly BetaContentBlock[]): string {
  return blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
}

class AnthropicConversation implements Conversation {
  private readonly api: Anthropic;
  private readonly messages: BetaMessageParam[];
  private effort: boolean | null = null;

  constructor(private readonly init: ConversationInit) {
    this.api = client(init.apiKey, init.timeoutMs, init.maxRetries);
    this.messages = [...init.history.map((h): BetaMessageParam => ({ role: h.role, content: h.text })), { role: 'user', content: init.userMessage }];
  }

  async step(req: StepRequest): Promise<StepResult> {
    const { model } = this.init;
    if (this.effort === null) this.effort = await supportsLowEffort(this.api, model, req.signal);
    const params: MessageCreateParamsNonStreaming = {
      model,
      max_tokens: MAX_TOKENS,
      system: req.system,
      messages: this.messages,
      tools: tools(req.tools),
      tool_choice: req.toolChoice === 'none' ? { type: 'none' } : { type: 'auto', disable_parallel_tool_use: true },
      ...(this.effort ? { output_config: { effort: 'low' as const } } : {}),
      ...(usesServerFallback(model) ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
    };
    const message: BetaMessage = await this.api.beta.messages.create(params, { signal: req.signal });
    if (message.stop_reason === 'refusal') return { text: '', toolCalls: [], refused: true, truncated: false };
    const { replay, calls } = replayableContent(message.content);
    // Response blocks are sent back as received (they include thinking signatures and fallback boundaries).
    if (replay.length) this.messages.push({ role: 'assistant', content: replay });
    return {
      // A fallback model continues from the declined model's partial text, so all text blocks form the answer.
      text: textOf(replay),
      toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.input })),
      refused: false,
      truncated: message.stop_reason === 'max_tokens',
    };
  }

  addToolResults(results: ToolResult[]): void {
    if (!results.length) return;
    const blocks: BetaToolResultBlockParam[] = results.map((r) => ({
      type: 'tool_result',
      tool_use_id: r.id,
      content: JSON.stringify(r.isError ? { error: r.output } : r.output),
      ...(r.isError ? { is_error: true } : {}),
    }));
    this.messages.push({ role: 'user', content: blocks });
  }
}

export const anthropicAdapter: ProviderAdapter = {
  provider: 'anthropic',

  async listModels(apiKey: string, opts: CallOptions) {
    const api = client(apiKey, opts.timeoutMs, 0);
    const listed: ListedModel[] = [];
    for await (const m of api.models.list({ limit: 100 }, opts.signal ? { signal: opts.signal } : undefined)) {
      if (m.lifecycle !== 'active') continue;
      listed.push({ id: m.id, label: m.display_name || m.id });
    }
    return finalizeModels('anthropic', listed);
  },

  async testConnection(apiKey: string, model: string, opts: CallOptions) {
    const api = client(apiKey, opts.timeoutMs, 0);
    const message = await api.beta.messages.create(
      {
        model,
        max_tokens: 2_000,
        system: 'This is an automated connection check.',
        messages: [{ role: 'user', content: 'Connection check: call the ping tool once with ok set to true.' }],
        tools: tools([PING_TOOL]),
        tool_choice: { type: 'auto' },
      },
      opts.signal ? { signal: opts.signal } : undefined,
    );
    const toolCalled = message.content.some((b) => b.type === 'tool_use' && b.name === PING_TOOL.name);
    return { toolCalled, answeredInText: !toolCalled && textOf(message.content).trim().length > 0 };
  },

  startConversation(init: ConversationInit) {
    return new AnthropicConversation(init);
  },
};

export function anthropicErrorInfo(err: unknown): ProviderErrorInfo {
  if (err instanceof APIConnectionTimeoutError || err instanceof APIUserAbortError) return { timedOut: true };
  if (err instanceof APIError) {
    return {
      ...(err.status !== undefined ? { status: err.status } : {}),
      code: err.errorCode,
      type: err.type,
      message: err.apiMessage ?? err.message,
      retryAfterSeconds: retryAfterFromHeaders(err.headers),
    };
  }
  return genericErrorInfo(err);
}
