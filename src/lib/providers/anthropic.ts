import type { ChatMessage, ChatResult, LLMClient, ProviderConfig, ToolDef } from './types';
import { LLMError } from './types';
import { depth, thinkingOf } from './thinking';
import { CHAT_TIMEOUT_MS, fetchJson, parseDataUrl, trimSlash } from './util';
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

/**
 * Output cap per call. Current Claude models think before answering (Opus 5.5 cannot turn
 * it off) and that thinking counts against max_tokens, so 4096 could cut a tool call off.
 * 16k stays well inside a non-streamed request's time.
 */
export const ANTHROPIC_MAX_TOKENS = 16000;

/**
 * Request fields a model may refuse with a 400: newer models reject any sampling parameter
 * (temperature), and a proxy may not know top-level cache_control. Each is dropped and the
 * request sent again when the error names it.
 */
const OPTIONAL_FIELDS: [field: string, refusal: RegExp][] = [
  ['temperature', /temperature|sampling/i],
  ['cache_control', /cache_control/i],
  // Older models (Sonnet 4.5, Haiku 4.5) and some proxies don't take effort.
  ['output_config', /effort|output_config/i],
];

/** "baseUrl|model|field" combinations refused once; later calls leave the field out. */
const refusedFields = new Set<string>();

/** The error to show for a Claude refusal (HTTP 200, stop_reason "refusal"), or null. */
export function refusalError(body: any): LLMError | null {
  if (body?.stop_reason !== 'refusal') return null;
  const why = [body.stop_details?.category, body.stop_details?.explanation].filter(Boolean).join(': ');
  return new LLMError(t(`Claude가 이 요청을 거절했습니다${why ? ` (${why})` : ''}.`, `Claude declined this request${why ? ` (${why})` : ''}.`));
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
    const body: any = {
      model: this.cfg.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      // Caches the conversation prefix: each agent step resends it, and a cache read costs a tenth.
      cache_control: { type: 'ephemeral' },
      system,
      messages: msgs,
    };
    if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    if (this.cfg.temperature != null) body.temperature = this.cfg.temperature;
    // Thinking depth. Current models think adaptively and effort sets how much; unset or "on"
    // keeps the model's default (medium on Opus 5.5, high on most others). Opus 5.5 and Fable
    // cannot stop thinking, so "off" asks for the least.
    const thinking = thinkingOf(this.cfg);
    const effort = thinking === 'off' ? 'low' : depth(thinking, 'max');
    if (effort) body.output_config = { effort };
    const key = `${trimSlash(this.cfg.baseUrl)}|${this.cfg.model}|`;
    for (const [field] of OPTIONAL_FIELDS) if (refusedFields.has(key + field)) delete body[field];
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/v1/messages`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal,
          timeoutMs: CHAT_TIMEOUT_MS,
        });
        break;
      } catch (e) {
        const refused = e instanceof LLMError && e.status === 400 && attempt < OPTIONAL_FIELDS.length ? OPTIONAL_FIELDS.find(([f, re]) => f in body && re.test(e.message)) : undefined;
        if (!refused) throw e;
        delete body[refused[0]];
        refusedFields.add(key + refused[0]);
      }
    }
    const refusal = refusalError(res);
    if (refusal) throw refusal;
    return parseAnthropicResponse(res);
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/v1/models?limit=100`, { headers: this.headers(), signal, timeoutMs: 8000 });
    if (!Array.isArray(res?.data)) throw new Error(t('Anthropic API 응답이 아닙니다.', 'Not an Anthropic API response.'));
    return res.data.map((m: any) => m.id);
  }
}
