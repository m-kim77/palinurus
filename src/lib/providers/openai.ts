import type { ChatMessage, ChatResult, LLMClient, ProviderConfig, ToolDef } from './types';
import { LLMError } from './types';
import { CHAT_TIMEOUT_MS, extractTextToolCalls, fetchJson, genId, isLocalUrl, MAX_OUTPUT_TOKENS, parseArgs, stripThink, trimSlash } from './util';
import { t } from '../i18n';

/** Converts our messages to the OpenAI chat-completions format. */
export function toOpenAIMessages(messages: ChatMessage[], opts: { reasoning?: boolean } = {}) {
  const out: any[] = [];
  let pendingImages: string[] = [];
  const flushImages = () => {
    if (!pendingImages.length) return;
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: '(Screenshot of the current page attached for the previous tool result.)' },
        ...pendingImages.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    });
    pendingImages = [];
  };
  for (const m of messages) {
    if (m.role !== 'tool') flushImages();
    switch (m.role) {
      case 'system':
        out.push({ role: 'system', content: m.content });
        break;
      case 'user':
        out.push(
          m.images?.length
            ? {
                role: 'user',
                content: [
                  { type: 'text', text: m.content },
                  ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
                ],
              }
            : { role: 'user', content: m.content },
        );
        break;
      case 'assistant':
        out.push({
          role: 'assistant',
          content: m.content || (m.toolCalls?.length ? null : ''),
          ...(opts.reasoning && m.reasoning ? { reasoning_content: m.reasoning } : {}),
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: 'function',
                  function: { name: c.name, arguments: JSON.stringify(c.arguments) },
                })),
              }
            : {}),
        });
        break;
      case 'tool':
        // OpenAI tool messages can't carry images; they are sent right after as a user message.
        out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
        if (m.images?.length) pendingImages.push(...m.images);
        break;
    }
  }
  flushImages();
  return out;
}

export function toOpenAITools(tools: ToolDef[]) {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

export function parseOpenAIResponse(body: any): ChatResult {
  const msg = body?.choices?.[0]?.message ?? {};
  const raw = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p: any) => p.text ?? '').join('') : '';
  const stripped = stripThink(raw);
  const text = extractTextToolCalls(stripped.content);
  const toolCalls = (msg.tool_calls ?? []).map((c: any) => ({
    id: c.id || genId(),
    name: c.function?.name ?? '',
    arguments: parseArgs(c.function?.arguments),
  }));
  if (!toolCalls.length) for (const c of text.calls) toolCalls.push({ id: genId(), ...c });
  return {
    content: text.content,
    toolCalls,
    reasoning: msg.reasoning_content || msg.reasoning || stripped.reasoning,
    promptTokens: body?.usage?.prompt_tokens,
  };
}

export class OpenAIClient implements LLMClient {
  constructor(private cfg: ProviderConfig) {}

  private headers() {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) h.Authorization = `Bearer ${this.cfg.apiKey}`;
    if (this.cfg.baseUrl.includes('openrouter.ai')) {
      h['X-Title'] = 'Browser Pilot';
    }
    return h;
  }

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<ChatResult> {
    const local = isLocalUrl(this.cfg.baseUrl);
    const body: any = {
      model: this.cfg.model,
      // Local servers' templates may want the thinking of earlier turns back; cloud APIs would reject the field.
      messages: toOpenAIMessages(messages, { reasoning: local }),
      stream: false,
    };
    if (tools.length) body.tools = toOpenAITools(tools);
    if (this.cfg.temperature != null) body.temperature = this.cfg.temperature;
    // Local servers (llama.cpp, vLLM, Unsloth Studio) take the chat template's
    // thinking switch here; cloud APIs would reject the unknown field.
    if (this.cfg.think != null && local) body.chat_template_kwargs = { enable_thinking: this.cfg.think };
    // LM Studio ignores the template switch for some models (Gemma 4 kept thinking ~1,800
    // tokens per paragraph); reasoning_effort "none" is what turns it off there.
    if (this.cfg.think === false && local) body.reasoning_effort = 'none';
    if (local) body.max_tokens = MAX_OUTPUT_TOKENS;
    const post = () =>
      fetchJson(`${trimSlash(this.cfg.baseUrl)}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
        timeoutMs: CHAT_TIMEOUT_MS,
      });
    let res;
    try {
      res = await post();
    } catch (e) {
      // Servers that only know low/medium/high (vLLM) reject "none": ask again without it.
      if (!(e instanceof LLMError && e.status === 400 && body.reasoning_effort && /reasoning/i.test(e.message))) throw e;
      delete body.reasoning_effort;
      res = await post();
    }
    return parseOpenAIResponse(res);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/models`, { headers: this.headers(), signal, timeoutMs: 8000 });
    if (!Array.isArray(res?.data)) throw new LLMError(t(`${this.cfg.baseUrl} 는 OpenAI 호환 API 응답이 아닙니다. 주소(보통 …/v1로 끝남)를 확인하세요.`, `${this.cfg.baseUrl} did not return an OpenAI-compatible response. Check the address (it usually ends in /v1).`));
    return res.data.map((m: any) => m.id).filter(Boolean).sort();
  }
}
