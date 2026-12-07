import type { ChatMessage, ChatResult, LLMClient, ModelStatus, ProviderConfig, ToolDef } from './types';
import { LLMError, type Effort, type Thinking } from './types';
import { depth, thinkingOf } from './thinking';
import { CHAT_TIMEOUT_MS, extractTextToolCalls, fetchJson, genId, MAX_OUTPUT_TOKENS, parseArgs, parseDataUrl, stripThink, trimSlash } from './util';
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
    reasoning: msg.thinking || stripped.reasoning,
    toolCalls,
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

export class OllamaClient implements LLMClient {
  constructor(private cfg: ProviderConfig) {}

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<ChatResult> {
    const body: any = {
      model: this.cfg.model,
      messages: toOllamaMessages(messages),
      stream: false,
      options: { num_ctx: this.cfg.numCtx || 16384, num_predict: MAX_OUTPUT_TOKENS, ...(this.cfg.temperature != null ? { temperature: this.cfg.temperature } : {}) },
      think: ollamaThink(thinkingOf(this.cfg)),
    };
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: t }));
    const url = `${trimSlash(this.cfg.baseUrl)}/api/chat`;
    const post = (b: any) =>
      fetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), signal, timeoutMs: CHAT_TIMEOUT_MS });
    let res;
    try {
      res = await post(body);
    } catch (e) {
      if (e instanceof LLMError && /think/i.test(e.message)) {
        // Only some models (gpt-oss) take a level; the rest only on/off, and models without
        // thinking reject the field.
        if (typeof body.think === 'string') {
          body.think = true;
          res = await post(body).catch((e2) => {
            if (!(e2 instanceof LLMError && /think/i.test(e2.message))) throw e2;
            delete body.think;
            return post(body);
          });
        } else {
          delete body.think;
          res = await post(body);
        }
      } else if (e instanceof LLMError && /does not support tools/i.test(e.message)) {
        throw new LLMError(t(`${this.cfg.model} 모델은 도구 호출(tool calling)을 지원하지 않습니다. qwen3, llama3.1, mistral 계열 등을 사용하세요.`, `${this.cfg.model} does not support tool calling. Use a qwen3, llama3.1 or mistral family model.`));
      } else throw e;
    }
    return parseOllamaResponse(res);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/api/tags`, { signal, timeoutMs: 5000 });
    if (!Array.isArray(res?.models)) throw new LLMError(t(`${this.cfg.baseUrl} 는 Ollama 서버가 아닙니다.`, `${this.cfg.baseUrl} is not an Ollama server.`));
    return res.models.map((m: any) => m.name).sort();
  }

  /** Installed models (/api/tags) and the ones in memory now (/api/ps). */
  async modelStatus(signal?: AbortSignal): Promise<ModelStatus> {
    const [models, ps] = await Promise.all([
      this.listModels(signal),
      fetchJson(`${trimSlash(this.cfg.baseUrl)}/api/ps`, { signal, timeoutMs: 3000 }).catch(() => null),
    ]);
    const loaded = Array.isArray(ps?.models) ? ps.models.map((m: any) => String(m.name ?? m.model)).filter(Boolean) : null;
    return { models: loaded ? [...loaded.filter((m: string) => models.includes(m)), ...models.filter((m) => !loaded.includes(m))] : models, loaded };
  }
}
