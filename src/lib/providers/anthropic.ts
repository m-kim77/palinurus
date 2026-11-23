import type { ChatMessage, ChatResult, LLMClient, ProviderConfig, ToolDef } from './types';
import { fetchJson, parseDataUrl, trimSlash } from './util';
import { t } from '../i18n';

function imageBlock(dataUrl: string) {
  const { mediaType, data } = parseDataUrl(dataUrl);
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

/** Converts our messages to the Anthropic Messages API format. */
export function toAnthropicMessages(messages: ChatMessage[]) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out: any[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      out.push({
        role: 'user',
        content: [{ type: 'text', text: m.content || '(empty)' }, ...(m.images ?? []).map(imageBlock)],
      });
    } else if (m.role === 'assistant') {
      const content: any[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments });
      out.push({ role: 'assistant', content: content.length ? content : [{ type: 'text', text: '…' }] });
    } else {
      const block = {
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: [{ type: 'text', text: m.content || '(no output)' }, ...(m.images ?? []).map(imageBlock)],
      };
      const prev = out[out.length - 1];
      // Consecutive tool results belong in one user message.
      if (prev?.role === 'user' && prev.content.every((b: any) => b.type === 'tool_result')) prev.content.push(block);
      else out.push({ role: 'user', content: [block] });
    }
  }
  return { system, messages: out };
}

export function parseAnthropicResponse(body: any): ChatResult {
  const blocks: any[] = body?.content ?? [];
  return {
    content: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
    reasoning: blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking).join('\n') || undefined,
    toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, arguments: b.input ?? {} })),
  };
}

export class AnthropicClient implements LLMClient {
  constructor(private cfg: ProviderConfig) {}

  private headers() {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.cfg.apiKey ?? '',
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    };
  }

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal): Promise<ChatResult> {
    const { system, messages: msgs } = toAnthropicMessages(messages);
    const body: any = { model: this.cfg.model, max_tokens: 4096, system, messages: msgs };
    if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    if (this.cfg.temperature != null) body.temperature = this.cfg.temperature;
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/v1/messages`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    return parseAnthropicResponse(res);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/v1/models?limit=100`, { headers: this.headers(), signal, timeoutMs: 8000 });
    if (!Array.isArray(res?.data)) throw new Error(t('Anthropic API 응답이 아닙니다.', 'Not an Anthropic API response.'));
    return res.data.map((m: any) => m.id);
  }
}
