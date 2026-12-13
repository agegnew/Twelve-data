// OpenAI adapter: Responses API with strict function tools, store:false and full output replay (reasoning items carry
// encrypted content that must go back with the tool outputs).
import OpenAI, { APIConnectionTimeoutError, APIError, APIUserAbortError, BadRequestError } from 'openai';
import { toResponseInputItems } from 'openai/lib/responses/ResponseInputItems';
import type { FunctionTool, Response, ResponseCreateParamsNonStreaming, ResponseInputItem } from 'openai/resources/responses/responses';
import { markParamRejected, paramSupported } from './capabilities.ts';
import { finalizeModels, openAiLabel } from './catalog.ts';
import { genericErrorInfo, retryAfterFromHeaders, type ProviderErrorInfo } from './errors.ts';
import { toolParameters } from './schema.ts';
import { PING_TOOL, requireKey, type CallOptions, type Conversation, type ConversationInit, type ProviderAdapter, type StepRequest, type StepResult, type ToolResult, type ToolSpec } from './types.ts';

const BASE_URL = 'https://api.openai.com/v1';
/** Reasoning tokens count against this, so it is generous; only tokens actually produced are billed. */
const MAX_OUTPUT_TOKENS = 12_000;
const NON_CHAT = /(image|dall-e|sora|tts|transcribe|whisper|audio|realtime|live|embedding|moderation|search|cyber|codex|computer|davinci|babbage|instruct)/i;

function client(apiKey: string, timeoutMs: number, maxRetries: number): OpenAI {
  return new OpenAI({ apiKey: requireKey(apiKey), baseURL: BASE_URL, timeout: timeoutMs, maxRetries, organization: null, project: null });
}

function tools(specs: ToolSpec[]): FunctionTool[] {
  return specs.map((t) => ({ type: 'function', name: t.name, description: t.description, strict: true, parameters: toolParameters(t, 'strict') }));
}

/** Models without reasoning support reject the parameter; the request is retried once without it. */
function rejectsReasoning(err: unknown): boolean {
  return err instanceof BadRequestError && /reasoning|effort/i.test(`${err.param ?? ''} ${err.message}`);
}

/**
 * Reasoning effort from fastest to omitted. A voice turn starts at "none", a typed one at "low"; each effort a model
 * rejects is remembered for this process, so the failed round trip happens once per model.
 */
const TIERS: Array<{ id: string; effort: string | null }> = [
  { id: 'reasoning:none', effort: 'none' },
  { id: 'reasoning:minimal', effort: 'minimal' },
  { id: 'reasoning', effort: 'low' },
  { id: 'reasoning:omit', effort: null },
];

export async function createWithReasoningFallback(
  api: Pick<OpenAI, 'responses'>,
  params: ResponseCreateParamsNonStreaming,
  state: { tier: number },
  signal?: AbortSignal,
): Promise<Response> {
  for (;;) {
    const t = TIERS[state.tier]!;
    const body = (t.effort ? { ...params, reasoning: { effort: t.effort } } : params) as ResponseCreateParamsNonStreaming;
    try {
      return await api.responses.create(body, signal ? { signal } : undefined);
    } catch (err) {
      if (!t.effort || !rejectsReasoning(err)) throw err;
      markParamRejected('openai', params.model ?? '', t.id);
      state.tier += 1;
    }
  }
}

const reasoningState = (model: string, fast = false): { tier: number } => {
  let tier = fast ? 0 : 2;
  while (tier < TIERS.length - 1 && !paramSupported('openai', model, TIERS[tier]!.id)) tier++;
  return { tier };
};

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

class OpenAiConversation implements Conversation {
  private readonly api: OpenAI;
  private readonly input: ResponseInputItem[];
  private readonly state: { tier: number };

  constructor(private readonly init: ConversationInit) {
    this.api = client(init.apiKey, init.timeoutMs, init.maxRetries);
    this.state = reasoningState(init.model, init.fast);
    this.input = [...init.history.map((h): ResponseInputItem => ({ role: h.role, content: h.text })), { role: 'user', content: init.userMessage }];
  }

  async step(req: StepRequest): Promise<StepResult> {
    const response = await createWithReasoningFallback(
      this.api,
      {
        model: this.init.model,
        instructions: req.system,
        input: this.input,
        tools: tools(req.tools),
        tool_choice: req.toolChoice,
        parallel_tool_calls: false,
        store: false,
        max_output_tokens: MAX_OUTPUT_TOKENS,
      },
      this.state,
      req.signal,
    );
    if (response.status === 'failed') throw new Error(response.error?.message ?? 'The response failed.');
    const calls = response.output.filter((item) => item.type === 'function_call');
    this.input.push(...toResponseInputItems(response.output));
    return {
      text: response.output_text ?? '',
      toolCalls: calls.map((c) => ({ id: c.call_id, name: c.name, args: parseArgs(c.arguments) })),
      refused: response.output.some((item) => item.type === 'message' && item.content.some((c) => c.type === 'refusal')),
      truncated: response.status === 'incomplete',
    };
  }

  addToolResults(results: ToolResult[]): void {
    for (const r of results) this.input.push({ type: 'function_call_output', call_id: r.id, output: JSON.stringify(r.isError ? { error: r.output } : r.output) });
  }
}

export const openAiAdapter: ProviderAdapter = {
  provider: 'openai',

  async listModels(apiKey: string, opts: CallOptions) {
    const api = client(apiKey, opts.timeoutMs, 0);
    const now = Date.now();
    const listed: Array<{ id: string; label: string; created: number }> = [];
    for await (const m of api.models.list(opts.signal ? { signal: opts.signal } : undefined)) {
      if (!/^(gpt-|o\d)/.test(m.id) || NON_CHAT.test(m.id)) continue;
      if (m.shutdown_date && Date.parse(m.shutdown_date) <= now) continue;
      listed.push({ id: m.id, label: openAiLabel(m.id), created: m.created });
    }
    listed.sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));
    return finalizeModels('openai', listed);
  },

  async testConnection(apiKey: string, model: string, opts: CallOptions) {
    const api = client(apiKey, opts.timeoutMs, 0);
    const response = await createWithReasoningFallback(
      api,
      {
        model,
        input: 'Connection check: call the ping tool once with ok set to true.',
        tools: tools([PING_TOOL]),
        tool_choice: { type: 'function', name: PING_TOOL.name },
        parallel_tool_calls: false,
        store: false,
        max_output_tokens: 2_000,
      },
      reasoningState(model),
      opts.signal,
    );
    const toolCalled = response.output.some((item) => item.type === 'function_call' && item.name === PING_TOOL.name);
    return { toolCalled, answeredInText: !toolCalled && (response.output_text ?? '').trim().length > 0 };
  },

  startConversation(init: ConversationInit) {
    return new OpenAiConversation(init);
  },
};

export function openAiErrorInfo(err: unknown): ProviderErrorInfo {
  if (err instanceof APIConnectionTimeoutError || err instanceof APIUserAbortError) return { timedOut: true };
  if (err instanceof APIError) {
    const body = err.error as { message?: unknown } | undefined;
    return {
      status: err.status,
      code: err.code ?? null,
      type: err.type ?? null,
      message: typeof body?.message === 'string' ? body.message : err.message,
      retryAfterSeconds: retryAfterFromHeaders(err.headers),
    };
  }
  return genericErrorInfo(err);
}
