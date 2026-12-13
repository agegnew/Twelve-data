// Provider-neutral seam between the agent loop and the three model SDKs. Nothing outside apps/api/src/ai/providers
// may depend on a provider response shape; tests substitute a fake adapter through providers/index.ts.
import type { AiModelInfo, AiProvider } from '@trace/contracts';

/** JSON Schema for one tool argument. `optional` fields are nullable+required for OpenAI strict mode, omitted elsewhere. */
export interface ToolField {
  schema: Record<string, unknown>;
  optional: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  fields: Record<string, ToolField>;
}

export interface ToolCall {
  /** Provider call identity (OpenAI call_id, Anthropic tool_use.id, Gemini functionCall.id or a generated stand-in). */
  id: string;
  name: string;
  /** Parsed arguments; `undefined` when the provider sent arguments that are not valid JSON. */
  args: unknown;
}

export interface StepResult {
  /** Visible answer text of this step (thinking/reasoning content excluded). */
  text: string;
  toolCalls: ToolCall[];
  /** The model declined for policy reasons (Anthropic stop_reason "refusal", Gemini safety block). */
  refused: boolean;
  /** Output was cut by the token limit. */
  truncated: boolean;
}

export interface ToolResult {
  id: string;
  name: string;
  output: unknown;
  isError: boolean;
}

export type ToolChoice = 'auto' | 'none';

export interface StepRequest {
  system: string;
  tools: ToolSpec[];
  toolChoice: ToolChoice;
  signal: AbortSignal;
}

/** One agent turn's provider-native history. The adapter owns the exact message shapes (signatures, reasoning items). */
export interface Conversation {
  step(req: StepRequest): Promise<StepResult>;
  addToolResults(results: ToolResult[]): void;
}

export interface HistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface ConversationInit {
  apiKey: string;
  model: string;
  /** Alternating prior turns, oldest first, starting with a user turn and ending with an assistant turn. */
  history: HistoryTurn[];
  userMessage: string;
  /** Per provider call. */
  timeoutMs: number;
  maxRetries: number;
  /** Voice turns: ask for the least thinking the model accepts, to answer sooner. */
  fast?: boolean;
}

export interface CallOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ConnectionTestResult {
  /** The model called the dummy tool, which proves tool calling works with this key and model. */
  toolCalled: boolean;
  /** Set when the provider answered in text instead (Anthropic cannot force a tool on current models). */
  answeredInText: boolean;
}

export interface ProviderAdapter {
  readonly provider: AiProvider;
  /** Live, filtered (chat + tool capable) model list for this key; `recommended` only on an id present in the list. */
  listModels(apiKey: string, opts: CallOptions): Promise<AiModelInfo[]>;
  /** One tiny real call that exercises tool calling. Throws provider errors (map them with providers/errors.ts). */
  testConnection(apiKey: string, model: string, opts: CallOptions): Promise<ConnectionTestResult>;
  startConversation(init: ConversationInit): Conversation;
}

/** All SDKs silently fall back to environment keys when apiKey is undefined; an empty key must never reach them. */
export function requireKey(apiKey: string): string {
  const key = apiKey.trim();
  if (!key) throw new Error('An API key is required.');
  return key;
}

export const PING_TOOL: ToolSpec = {
  name: 'ping',
  description: 'Connection check. Call it once with ok set to true.',
  fields: { ok: { schema: { type: 'boolean', description: 'Always true.' }, optional: false } },
};
