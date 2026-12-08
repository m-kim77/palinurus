export type ProviderKind = 'ollama' | 'openai' | 'anthropic';

/** Thinking depth. Anthropic takes all five; OpenAI-style APIs take low/medium/high (some xhigh). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** How much the model thinks: off, on (at the model's own depth) or a depth. */
export const THINKING = ['off', 'on', ...EFFORTS] as const;
export type Thinking = (typeof THINKING)[number];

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
   * How much the model thinks per call, translated for each API (see thinking.ts).
   * Unset = whatever the server does by default.
   */
  thinking?: Thinking;
  /** Older settings and tests: true = thinking "on", false = "off". `thinking` wins. */
  think?: boolean;
  temperature?: number;
  /**
   * Local servers: before each run, switch to the model the server has loaded when it is not
   * this one (Unsloth Studio, LM Studio, Ollama report what is loaded). Unset = on.
   */
  followLoaded?: boolean;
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

export interface ChatDelta {
  /** Incremental answer text. */
  text?: string;
  /** Incremental reasoning / thinking text. */
  reasoning?: string;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  reasoning?: string;
  /** Prompt tokens actually processed, when the server reports it. */
  promptTokens?: number;
  /** Completion / output tokens generated, when the server reports it. */
  outputTokens?: number;
  /** Time from request start to first content/reasoning/tool delta, in milliseconds. */
  ttftMs?: number;
  /** Generation time in milliseconds (e.g. Ollama eval_duration), for tok/s. */
  evalMs?: number;
  /** Set when the server answered with its loaded model instead of the configured one. */
  servedModel?: string;
  /**
   * The reply stopped at the output token limit (Anthropic stop_reason "max_tokens", OpenAI
   * finish_reason "length", Ollama done_reason "length"): its text or a tool call in it is cut off.
   */
  truncated?: boolean;
}

export interface ModelStatus {
  /** Chat models the server offers, loaded ones first. */
  models: string[];
  /** The ones in memory now; null when the server does not say (llama.cpp, vLLM, cloud APIs). */
  loaded: string[] | null;
}

export interface LLMClient {
  chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult>;
  listModels(signal?: AbortSignal): Promise<string[]>;
  modelStatus?(signal?: AbortSignal): Promise<ModelStatus>;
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
