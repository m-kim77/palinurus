export type ProviderKind = 'ollama' | 'openai' | 'anthropic';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: ProviderKind;
  /** Ollama: http://localhost:11434 · OpenAI-compatible: …/v1 · Anthropic: https://api.anthropic.com */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Send screenshots to the model (vision models only). */
  vision?: boolean;
  /** Ollama only: context window. Ollama's default is too small for page snapshots. */
  numCtx?: number;
  /**
   * Enable "thinking" for reasoning models (slower, better choices). Ollama: `think`;
   * local OpenAI-compatible servers: `chat_template_kwargs.enable_thinking`. Unset = server default.
   */
  think?: boolean;
  temperature?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'system'; content: string }
  /** keepImages: the images are the user's own attachments, not a page screenshot; never pruned. */
  | { role: 'user'; content: string; images?: string[]; keepImages?: boolean }
  /** reasoning: the model's thinking, sent back to local servers whose templates expect it. */
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; reasoning?: string }
  | { role: 'tool'; toolCallId: string; name: string; content: string; images?: string[] };

export interface JSONSchema {
  type: string;
  properties?: Record<string, JSONSchema & { description?: string; enum?: unknown[] }>;
  required?: string[];
  items?: JSONSchema;
  description?: string;
  enum?: unknown[];
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: JSONSchema;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  reasoning?: string;
  /** Prompt tokens actually processed, when the server reports it. */
  promptTokens?: number;
  /** Set when the server answered with its loaded model instead of the configured one. */
  servedModel?: string;
}

export interface LLMClient {
  chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<ChatResult>;
  listModels(signal?: AbortSignal): Promise<string[]>;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public status?: number,
    /** OpenAI-style error code and param from the body (e.g. "model_not_found", "model"). */
    public code?: string,
    public param?: string,
  ) {
    super(message);
  }
}
