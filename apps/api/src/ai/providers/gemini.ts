// Gemini adapter: generateContent with manual function calling. The model turn is pushed back verbatim (it carries
// thoughtSignature) and all function responses of a step go back in ONE user turn, after all calls.
import { ApiError, FinishReason, FunctionCallingConfigMode, GoogleGenAI, ThinkingLevel, type Content, type FunctionDeclaration, type GenerateContentConfig, type GenerateContentResponse, type Part } from '@google/genai';
import { markParamRejected, paramSupported } from './capabilities.ts';
import { finalizeModels, type ListedModel } from './catalog.ts';
import { genericErrorInfo, type ProviderErrorInfo } from './errors.ts';
import { toolParameters } from './schema.ts';
import { PING_TOOL, requireKey, type CallOptions, type Conversation, type ConversationInit, type ProviderAdapter, type StepRequest, type StepResult, type ToolResult, type ToolSpec } from './types.ts';

const BASE_URL = 'https://generativelanguage.googleapis.com/';
const MAX_OUTPUT_TOKENS = 8_000;
const NON_CHAT = /(image|tts|live|embedding|transcribe|banana|omni|genie|lyria|robotics|research|agent|antigravity|decision|veo|imagen|aqa|learnlm)/i;
/** Documented function-calling models (research, 2026-12-12); prefixes so preview/dated variants are kept. */
const FUNCTION_CALLING = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'];
const REFUSAL_REASONS = new Set<string>([FinishReason.SAFETY, FinishReason.PROHIBITED_CONTENT, FinishReason.BLOCKLIST, FinishReason.SPII, FinishReason.RECITATION]);

function client(apiKey: string, timeoutMs: number): GoogleGenAI {
  // Explicit vertexai/baseUrl: the SDK otherwise reads GOOGLE_GENAI_USE_VERTEXAI / GOOGLE_GEMINI_BASE_URL from the env.
  return new GoogleGenAI({ apiKey: requireKey(apiKey), vertexai: false, httpOptions: { baseUrl: BASE_URL, timeout: timeoutMs } });
}

function declarations(specs: ToolSpec[]): FunctionDeclaration[] {
  return specs.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: toolParameters(t, 'plain') }));
}

function rejectsThinking(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && /thinking/i.test(err.message);
}

/**
 * Thinking settings from fastest to none. A voice turn starts at MINIMAL, a typed one at LOW; each setting a model
 * rejects is remembered for this process, so the failed round trip happens once per model.
 */
const TIERS: Array<{ id: string; config: GenerateContentConfig['thinkingConfig'] | null }> = [
  { id: 'thinking:minimal', config: { thinkingLevel: ThinkingLevel.MINIMAL } },
  { id: 'thinking', config: { thinkingLevel: ThinkingLevel.LOW } },
  { id: 'thinking:budget0', config: { thinkingBudget: 0 } },
  { id: 'thinking:none', config: null },
];

export function thinkingState(model: string, fast = false): { tier: number } {
  let tier = fast ? 0 : 1;
  while (tier < TIERS.length - 1 && !paramSupported('gemini', model, TIERS[tier]!.id)) tier++;
  return { tier };
}

export async function generateWithThinkingFallback(
  ai: Pick<GoogleGenAI, 'models'>,
  model: string,
  contents: Content[],
  config: GenerateContentConfig,
  state: { tier: number },
): Promise<GenerateContentResponse> {
  for (;;) {
    const t = TIERS[state.tier]!;
    try {
      return await ai.models.generateContent({ model, contents, config: t.config ? { ...config, thinkingConfig: t.config } : config });
    } catch (err) {
      if (!t.config || !rejectsThinking(err)) throw err;
      markParamRejected('gemini', model, t.id);
      state.tier += 1;
    }
  }
}

class GeminiConversation implements Conversation {
  private readonly ai: GoogleGenAI;
  private readonly contents: Content[];
  private readonly state: { tier: number };
  /** Generated stand-in ids for calls the API sent without one, mapped back so the response omits the id too. */
  private readonly realIds = new Map<string, string | undefined>();
  private counter = 0;

  constructor(private readonly init: ConversationInit) {
    this.ai = client(init.apiKey, init.timeoutMs);
    this.state = thinkingState(init.model, init.fast);
    this.contents = [
      ...init.history.map((h): Content => ({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: h.text }] })),
      { role: 'user', parts: [{ text: init.userMessage }] },
    ];
  }

  async step(req: StepRequest): Promise<StepResult> {
    const response = await this.withRetries(() =>
      generateWithThinkingFallback(
        this.ai,
        this.init.model,
        this.contents,
        {
          systemInstruction: req.system,
          tools: [{ functionDeclarations: declarations(req.tools) }],
          toolConfig: { functionCallingConfig: { mode: req.toolChoice === 'none' ? FunctionCallingConfigMode.NONE : FunctionCallingConfigMode.AUTO } },
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          abortSignal: req.signal,
        },
        this.state,
      ),
    );
    const candidate = response.candidates?.[0];
    if (!candidate) return { text: '', toolCalls: [], refused: response.promptFeedback?.blockReason !== undefined, truncated: false };
    // Verbatim: rebuilding parts from response.functionCalls would drop the thought signature (400 on the next call).
    if (candidate.content) this.contents.push(candidate.content);
    const parts: Part[] = candidate.content?.parts ?? [];
    const text = parts
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('');
    const toolCalls = parts.flatMap((p) => {
      if (!p.functionCall) return [];
      const id = p.functionCall.id ?? `gemini_call_${++this.counter}`;
      this.realIds.set(id, p.functionCall.id);
      return [{ id, name: p.functionCall.name ?? '', args: p.functionCall.args ?? {} }];
    });
    const reason = candidate.finishReason ?? '';
    return { text, toolCalls, refused: REFUSAL_REASONS.has(reason) && toolCalls.length === 0 && !text, truncated: reason === FinishReason.MAX_TOKENS };
  }

  addToolResults(results: ToolResult[]): void {
    const parts: Part[] = results.map((r) => {
      const id = this.realIds.get(r.id);
      return { functionResponse: { ...(id ? { id } : {}), name: r.name, response: r.isError ? { error: r.output } : { output: r.output } } };
    });
    this.contents.push({ role: 'user', parts });
  }

  /** The Gemini SDK does not retry by default; one retry on 429/5xx matches the other adapters' maxRetries. */
  private async withRetries<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const retryable = err instanceof ApiError && (err.status === 429 || err.status >= 500);
        if (!retryable || attempt >= this.init.maxRetries) throw err;
      }
    }
  }
}

export const geminiAdapter: ProviderAdapter = {
  provider: 'gemini',

  async listModels(apiKey: string, opts: CallOptions) {
    const ai = client(apiKey, opts.timeoutMs);
    const chat: ListedModel[] = [];
    const pager = await ai.models.list({ config: { pageSize: 100, ...(opts.signal ? { abortSignal: opts.signal } : {}) } });
    for await (const m of pager) {
      const id = (m.name ?? '').replace(/^models\//, '');
      if (!id.startsWith('gemini-') || !m.supportedActions?.includes('generateContent') || NON_CHAT.test(id)) continue;
      chat.push({ id, label: m.displayName ?? id });
    }
    const toolCapable = chat.filter((m) => FUNCTION_CALLING.some((p) => m.id === p || m.id.startsWith(`${p}-`)));
    // A model newer than the documented list should not leave the picker empty.
    return finalizeModels('gemini', toolCapable.length ? toolCapable : chat);
  },

  async testConnection(apiKey: string, model: string, opts: CallOptions) {
    const ai = client(apiKey, opts.timeoutMs);
    const response = await generateWithThinkingFallback(
      ai,
      model,
      [{ role: 'user', parts: [{ text: 'Connection check: call the ping tool once with ok set to true.' }] }],
      {
        tools: [{ functionDeclarations: declarations([PING_TOOL]) }],
        toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.ANY, allowedFunctionNames: [PING_TOOL.name] } },
        maxOutputTokens: 2_000,
        ...(opts.signal ? { abortSignal: opts.signal } : {}),
      },
      thinkingState(model),
    );
    const parts = response.candidates?.[0]?.content?.parts ?? [];
    const toolCalled = parts.some((p) => p.functionCall?.name === PING_TOOL.name);
    const answeredInText = !toolCalled && parts.some((p) => typeof p.text === 'string' && p.text.trim() && !p.thought);
    return { toolCalled, answeredInText };
  },

  startConversation(init: ConversationInit) {
    return new GeminiConversation(init);
  },
};

interface GeminiErrorBody {
  error?: { code?: number; message?: string; status?: string; details?: Array<{ '@type'?: string; reason?: string; retryDelay?: string }> };
}

/** Gemini's ApiError message is the JSON error body (sometimes prefixed with "got status: …"). */
export function geminiErrorInfo(err: unknown): ProviderErrorInfo {
  if (!(err instanceof ApiError)) return genericErrorInfo(err);
  let body: GeminiErrorBody = {};
  const start = err.message.indexOf('{');
  if (start >= 0) {
    try {
      body = JSON.parse(err.message.slice(start)) as GeminiErrorBody;
    } catch {
      body = {};
    }
  }
  const details = body.error?.details ?? [];
  const reason = details.find((d) => typeof d.reason === 'string')?.reason;
  const delay = details.find((d) => typeof d.retryDelay === 'string')?.retryDelay;
  const delaySeconds = delay ? Number.parseFloat(delay) : Number.NaN;
  return {
    status: err.status,
    code: reason ?? body.error?.status ?? null,
    type: body.error?.status ?? null,
    message: body.error?.message ?? err.message,
    ...(Number.isFinite(delaySeconds) ? { retryAfterSeconds: delaySeconds } : {}),
  };
}
