import type { ChatDelta, ChatMessage, ChatResult, LLMClient, ModelStatus, ProviderConfig, ToolCall, ToolDef } from './types';
import { LLMError, type Effort, type Thinking } from './types';
import { depth, thinkingOf } from './thinking';
import { CHAT_TIMEOUT_MS, extractTextToolCalls, fetchJson, genId, iterStreamLines, MAX_OUTPUT_TOKENS, parseArgs, parseDataUrl, STREAM_IDLE_TIMEOUT_MS, stripThink, ThinkStreamSplitter, trimSlash, withIdleFetch } from './util';
import { t } from '../i18n';

/**
 * Native Ollama API (/api/chat). Used instead of the OpenAI-compatible
 * endpoint because only the native API lets us raise num_ctx — Ollama's default
 * context is too small for page snapshots and silently truncates them.
 */
export function toOllamaMessages(messages: ChatMessage[]) {
  return messages.map((m) => {
    switch (m.role) {
      case 'system':
        return { role: 'system', content: m.content };
      case 'user':
        return { role: 'user', content: m.content, ...(m.images?.length ? { images: m.images.map((i) => parseDataUrl(i).data) } : {}) };
      case 'assistant':
        return {
          role: 'assistant',
          content: m.content,
          ...(m.toolCalls?.length
            ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) }
            : {}),
        };
      case 'tool':
        return {
          role: 'tool',
          tool_name: m.name,
          content: m.content,
          ...(m.images?.length ? { images: m.images.map((i) => parseDataUrl(i).data) } : {}),
        };
    }
  });
}

export function parseOllamaResponse(body: any): ChatResult {
  const msg = body?.message ?? {};
  const stripped = stripThink(msg.content ?? '');
  const text = extractTextToolCalls(stripped.content);
  const toolCalls = (msg.tool_calls ?? []).map((c: any) => ({
    id: genId(),
    name: c.function?.name ?? '',
    arguments: parseArgs(c.function?.arguments),
  }));
  if (!toolCalls.length) for (const c of text.calls) toolCalls.push({ id: genId(), ...c });
  return {
    content: text.content,
    promptTokens: body?.prompt_eval_count,
    outputTokens: body?.eval_count,
    evalMs: typeof body?.eval_duration === 'number' && body.eval_duration > 0 ? body.eval_duration / 1e6 : undefined,
    reasoning: msg.thinking || stripped.reasoning,
    toolCalls,
    truncated: body?.done_reason === 'length' || undefined,
  };
}

/** Parses an Ollama /api/chat NDJSON stream into the same ChatResult as parseOllamaResponse. */
export async function parseOllamaStream(
  body: ReadableStream<Uint8Array>,
  onDelta?: (delta: ChatDelta) => void,
  startMs = Date.now(),
  onActivity?: () => void,
): Promise<ChatResult> {
  let rawContent = '';
  let rawReasoning = '';
  const toolCalls: ToolCall[] = [];
  let promptTokens: number | undefined;
  let outputTokens: number | undefined;
  let evalMs: number | undefined;
  let firstTokenAt: number | undefined;
  let sawDone = false;
  let truncated = false;
  const markFirst = () => {
    if (firstTokenAt == null) firstTokenAt = Date.now();
  };
  const splitter = new ThinkStreamSplitter((d) => {
    markFirst();
    onDelta?.(d);
  });

  for await (const line of iterStreamLines(body, onActivity)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let chunk: any;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (chunk?.error) throw new LLMError(String(chunk.error));
    const msg = chunk?.message ?? {};
    if (typeof msg.thinking === 'string' && msg.thinking) {
      markFirst();
      rawReasoning += msg.thinking;
      onDelta?.({ reasoning: msg.thinking });
    }
    if (typeof msg.content === 'string' && msg.content) {
      rawContent += msg.content;
      splitter.push(msg.content);
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const c of msg.tool_calls) {
        markFirst();
        toolCalls.push({ id: genId(), name: c.function?.name ?? '', arguments: parseArgs(c.function?.arguments) });
      }
    }
    if (chunk?.done === true) {
      sawDone = true;
      if (typeof chunk.prompt_eval_count === 'number') promptTokens = chunk.prompt_eval_count;
      if (typeof chunk.eval_count === 'number') outputTokens = chunk.eval_count;
      if (typeof chunk.eval_duration === 'number' && chunk.eval_duration > 0) evalMs = chunk.eval_duration / 1e6;
      truncated = chunk.done_reason === 'length';
    }
  }
  splitter.flush();
  if (!sawDone) throw new LLMError('stream ended early');

  const stripped = stripThink(rawContent);
  const text = extractTextToolCalls(stripped.content);
  if (!toolCalls.length) for (const c of text.calls) toolCalls.push({ id: genId(), ...c });
  const ttftMs = firstTokenAt != null ? Math.max(0, firstTokenAt - startMs) : undefined;
  const fallbackEvalMs = firstTokenAt != null ? Math.max(1, Date.now() - firstTokenAt) : undefined;
  return {
    content: text.content,
    promptTokens,
    outputTokens,
    ttftMs,
    evalMs: evalMs ?? fallbackEvalMs,
    reasoning: rawReasoning || stripped.reasoning,
    toolCalls,
    truncated: truncated || undefined,
  };
}

/**
 * Ollama's `think`: true/false, or "low"/"medium"/"high" for models with levels (gpt-oss).
 * Unset stays off, as Ollama connections always were: thinking makes small models slow.
 */
export function ollamaThink(thinking: Thinking | undefined): boolean | Effort {
  if (thinking == null || thinking === 'off') return false;
  return depth(thinking, 'high') ?? true;
}

interface OllamaModel {
  name?: string;
  model?: string;
  capabilities?: string[];
}

const modelName = (m: OllamaModel) => m.name ?? m.model ?? '';
const canChat = (m: OllamaModel) => !m.capabilities?.length || m.capabilities.includes('completion');

export class OllamaClient implements LLMClient {
  constructor(private cfg: ProviderConfig) {}

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult> {
    const body: any = {
      model: this.cfg.model,
      messages: toOllamaMessages(messages),
      stream: !!onDelta,
      options: { num_ctx: this.cfg.numCtx || 16384, num_predict: MAX_OUTPUT_TOKENS, ...(this.cfg.temperature != null ? { temperature: this.cfg.temperature } : {}) },
      think: ollamaThink(thinkingOf(this.cfg)),
    };
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: t }));
    const url = `${trimSlash(this.cfg.baseUrl)}/api/chat`;
    const post = (b: any) => {
      const startMs = Date.now();
      return withIdleFetch(
        url,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), signal, timeoutMs: CHAT_TIMEOUT_MS, idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS },
        async (res, touch) => {
          const ct = (res.headers.get('content-type') ?? '').toLowerCase();
          if (b.stream && res.body && !ct.includes('application/json')) {
            return parseOllamaStream(res.body, onDelta, startMs, touch);
          }
          const text = await res.text();
          // Try single JSON object first (servers ignoring stream:true, pretty-printed JSON, or trailing \n);
          // if that fails while streaming, parse as NDJSON sent under application/json.
          try {
            const json = text ? JSON.parse(text) : undefined;
            return parseOllamaResponse(json);
          } catch (e) {
            if (b.stream && text.includes('\n')) {
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode(text));
                  controller.close();
                },
              });
              return parseOllamaStream(stream, onDelta, startMs, touch);
            }
            throw e;
          }
        },
      );
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return await post(body);
      } catch (e) {
        if (!(e instanceof LLMError) || attempt >= 4) throw e;
        // Only an HTTP 400 is the server refusing an option. A dropped stream ("stream ended
        // early") has no status and goes to chatWithRetry, not a silent non-streamed re-send.
        const refused = e.status === 400;
        if (refused && /think/i.test(e.message) && 'think' in body) {
          // Only some models (gpt-oss) take a level; the rest only on/off, and models without
          // thinking reject the field.
          if (typeof body.think === 'string') body.think = true;
          else delete body.think;
        } else if (refused && body.stream && /stream/i.test(e.message)) {
          body.stream = false;
        } else if (/does not support tools/i.test(e.message)) {
          throw new LLMError(t(`${this.cfg.model} 모델은 도구 호출(tool calling)을 지원하지 않습니다. qwen3, llama3.1, mistral 계열 등을 사용하세요.`, `${this.cfg.model} does not support tool calling. Use a qwen3, llama3.1 or mistral family model.`));
        } else throw e;
      }
    }
  }

  private async installed(signal?: AbortSignal): Promise<OllamaModel[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/api/tags`, { signal, timeoutMs: 5000 });
    if (!Array.isArray(res?.models)) throw new LLMError(t(`${this.cfg.baseUrl} 는 Ollama 서버가 아닙니다.`, `${this.cfg.baseUrl} is not an Ollama server.`));
    return res.models;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return (await this.installed(signal)).filter(canChat).map(modelName).filter(Boolean).sort();
  }

  /** Installed models (/api/tags) and the ones in memory now (/api/ps). */
  async modelStatus(signal?: AbortSignal): Promise<ModelStatus> {
    const [installed, ps] = await Promise.all([
      this.installed(signal),
      fetchJson(`${trimSlash(this.cfg.baseUrl)}/api/ps`, { signal, timeoutMs: 3000 }).catch(() => null),
    ]);
    const running: OllamaModel[] | null = Array.isArray(ps?.models) ? ps.models : null;
    const excluded = new Set([...installed, ...(running ?? [])].filter((m) => !canChat(m)).map(modelName));
    const eligible = (name: string) => !!name && !excluded.has(name);
    const models = installed.map(modelName).filter(eligible).sort();
    const loaded = running?.map(modelName).filter(eligible) ?? null;
    return { models: loaded ? [...loaded.filter((m: string) => models.includes(m)), ...models.filter((m) => !loaded.includes(m))] : models, loaded };
  }
}
