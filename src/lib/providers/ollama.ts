import type { ChatMessage, ChatResult, LLMClient, ProviderConfig, ToolDef } from './types';
import { LLMError } from './types';
import { fetchJson, genId, parseArgs, parseDataUrl, stripThink, trimSlash } from './util';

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
  const { content, reasoning } = stripThink(msg.content ?? '');
  return {
    content,
    promptTokens: body?.prompt_eval_count,
    reasoning: msg.thinking || reasoning,
    toolCalls: (msg.tool_calls ?? []).map((c: any) => ({
      id: genId(),
      name: c.function?.name ?? '',
      arguments: parseArgs(c.function?.arguments),
    })),
  };
}

export class OllamaClient implements LLMClient {
  constructor(private cfg: ProviderConfig) {}

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<ChatResult> {
    const body: any = {
      model: this.cfg.model,
      messages: toOllamaMessages(messages),
      stream: false,
      options: { num_ctx: this.cfg.numCtx || 16384, ...(this.cfg.temperature != null ? { temperature: this.cfg.temperature } : {}) },
      think: !!this.cfg.think,
    };
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: t }));
    const url = `${trimSlash(this.cfg.baseUrl)}/api/chat`;
    const post = (b: any) =>
      fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), signal });
    let res;
    try {
      res = await post(body);
    } catch (e) {
      // Models without thinking support reject the `think` field.
      if (e instanceof LLMError && /think/i.test(e.message)) {
        delete body.think;
        res = await post(body);
      } else if (e instanceof LLMError && /does not support tools/i.test(e.message)) {
        throw new LLMError(`${this.cfg.model} 모델은 도구 호출(tool calling)을 지원하지 않습니다. qwen3, llama3.1, mistral 계열 등을 사용하세요.`);
      } else throw e;
    }
    return parseOllamaResponse(res);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/api/tags`, { signal, timeoutMs: 5000 });
    if (!Array.isArray(res?.models)) throw new LLMError(`${this.cfg.baseUrl} 는 Ollama 서버가 아닙니다.`);
    return res.models.map((m: any) => m.name).sort();
  }
}
