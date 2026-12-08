import type { ChatDelta, ChatMessage, ChatResult, LLMClient, ProviderConfig, ToolCall, ToolDef } from './types';
import { LLMError } from './types';
import { depth, thinkingOf } from './thinking';
import { CHAT_TIMEOUT_MS, errorText, fetchJson, genId, iterSseEvents, parseArgs, parseDataUrl, STREAM_IDLE_TIMEOUT_MS, trimSlash, withIdleFetch } from './util';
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

function anthropicInputTokens(usage: any): number | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const parts = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens].filter((n): n is number => typeof n === 'number');
  return parts.length ? parts.reduce((a, b) => a + b, 0) : undefined;
}

/** Stop reasons that mean the reply was cut off before the model finished it. */
const CUT_OFF_STOPS = new Set(['max_tokens', 'model_context_window_exceeded']);
const isCutOff = (stopReason: unknown) => typeof stopReason === 'string' && CUT_OFF_STOPS.has(stopReason);

export function parseAnthropicResponse(body: any): ChatResult {
  const blocks: any[] = body?.content ?? [];
  return {
    content: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
    reasoning: blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking).join('\n') || undefined,
    toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, arguments: b.input ?? {} })),
    promptTokens: anthropicInputTokens(body?.usage),
    outputTokens: typeof body?.usage?.output_tokens === 'number' ? body.usage.output_tokens : undefined,
    truncated: isCutOff(body?.stop_reason) || undefined,
  };
}

/** Parses an Anthropic Messages SSE stream into the same ChatResult as parseAnthropicResponse. */
export async function parseAnthropicStream(
  body: ReadableStream<Uint8Array>,
  onDelta?: (delta: ChatDelta) => void,
  startMs = Date.now(),
  onActivity?: () => void,
): Promise<ChatResult> {
  type Block = { type: string; text: string; thinking: string; id?: string; name?: string; inputJson: string; input?: Record<string, unknown> };
  const blocks = new Map<number, Block>();
  let promptTokens: number | undefined;
  let outputTokens: number | undefined;
  let stopReason: string | undefined;
  let stopDetails: unknown;
  let sawStop = false;
  let firstTokenAt: number | undefined;
  const markFirst = () => {
    if (firstTokenAt == null) firstTokenAt = Date.now();
  };

  for await (const sse of iterSseEvents(body, onActivity)) {
    const payload = sse.data.trim();
    if (!payload) continue;
    let ev: any;
    try {
      ev = JSON.parse(payload);
    } catch {
      continue;
    }
    const type = ev?.type || sse.event;
    if (type === 'error') throw new LLMError(errorText(ev) || 'Anthropic stream error');
    if (type === 'message_stop') {
      sawStop = true;
    } else if (type === 'message_start') {
      promptTokens = anthropicInputTokens(ev?.message?.usage) ?? promptTokens;
    } else if (type === 'content_block_start') {
      const idx = typeof ev.index === 'number' ? ev.index : blocks.size;
      const b = ev.content_block ?? {};
      const entry: Block = {
        type: String(b.type ?? ''),
        text: typeof b.text === 'string' ? b.text : '',
        thinking: typeof b.thinking === 'string' ? b.thinking : '',
        id: typeof b.id === 'string' ? b.id : undefined,
        name: typeof b.name === 'string' ? b.name : undefined,
        inputJson: '',
        input: b.input && typeof b.input === 'object' ? b.input : undefined,
      };
      blocks.set(idx, entry);
      if (entry.type === 'text' && entry.text) {
        markFirst();
        onDelta?.({ text: entry.text });
      } else if (entry.type === 'thinking' && entry.thinking) {
        markFirst();
        onDelta?.({ reasoning: entry.thinking });
      } else if (entry.type === 'tool_use') {
        markFirst();
      }
    } else if (type === 'content_block_delta') {
      const idx = typeof ev.index === 'number' ? ev.index : blocks.size - 1;
      const entry = blocks.get(idx);
      const d = ev.delta ?? {};
      if (!entry) continue;
      if (d.type === 'text_delta' && typeof d.text === 'string' && d.text) {
        markFirst();
        entry.text += d.text;
        onDelta?.({ text: d.text });
      } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
        markFirst();
        entry.thinking += d.thinking;
        onDelta?.({ reasoning: d.thinking });
      } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        markFirst();
        entry.inputJson += d.partial_json;
      }
    } else if (type === 'message_delta') {
      if (typeof ev.delta?.stop_reason === 'string') stopReason = ev.delta.stop_reason;
      if (ev.delta?.stop_details) stopDetails = ev.delta.stop_details;
      if (typeof ev.usage?.output_tokens === 'number') outputTokens = ev.usage.output_tokens;
    }
  }

  const refusal = refusalError({ stop_reason: stopReason, stop_details: stopDetails });
  if (refusal) throw refusal;
  if (!sawStop) throw new LLMError('stream ended early');

  const ordered = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
  const toolCalls: ToolCall[] = ordered
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({
      id: b.id || genId(),
      name: b.name ?? '',
      arguments: b.inputJson.trim() ? parseArgs(b.inputJson) : (b.input ?? {}),
    }));
  const now = Date.now();
  const ttftMs = firstTokenAt != null ? Math.max(0, firstTokenAt - startMs) : undefined;
  const evalMs = firstTokenAt != null ? Math.max(1, now - firstTokenAt) : undefined;
  return {
    content: ordered.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(),
    reasoning: ordered.filter((b) => b.type === 'thinking').map((b) => b.thinking).join('\n') || undefined,
    toolCalls,
    promptTokens,
    outputTokens,
    ttftMs,
    evalMs,
    truncated: isCutOff(stopReason) || undefined,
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

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult> {
    const { system, messages: msgs } = toAnthropicMessages(messages);
    const body: any = {
      model: this.cfg.model,
      max_tokens: ANTHROPIC_MAX_TOKENS,
      // Caches the conversation prefix: each agent step resends it, and a cache read costs a tenth.
      cache_control: { type: 'ephemeral' },
      system,
      messages: msgs,
    };
    if (onDelta) body.stream = true;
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
    if (body.stream && refusedFields.has(key + 'stream')) delete body.stream;
    for (let attempt = 0; ; attempt++) {
      try {
        const startMs = Date.now();
        return await withIdleFetch(
          `${trimSlash(this.cfg.baseUrl)}/v1/messages`,
          {
            method: 'POST',
            headers: this.headers(),
            body: JSON.stringify(body),
            signal,
            timeoutMs: CHAT_TIMEOUT_MS,
            idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
          },
          async (res, touch) => {
            const ct = (res.headers.get('content-type') ?? '').toLowerCase();
            if (body.stream && res.body && !ct.includes('application/json')) {
              return parseAnthropicStream(res.body, onDelta, startMs, touch);
            }
            const text = await res.text();
            const json = text ? JSON.parse(text) : undefined;
            const refusal = refusalError(json);
            if (refusal) throw refusal;
            return parseAnthropicResponse(json);
          },
        );
      } catch (e) {
        if (e instanceof LLMError && e.status === 400 && body.stream && /stream/i.test(e.message)) {
          delete body.stream;
          refusedFields.add(key + 'stream');
          continue;
        }
        const refused = e instanceof LLMError && e.status === 400 && attempt < OPTIONAL_FIELDS.length + 1 ? OPTIONAL_FIELDS.find(([f, re]) => f in body && re.test(e.message)) : undefined;
        if (!refused) throw e;
        delete body[refused[0]];
        refusedFields.add(key + refused[0]);
      }
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/v1/models?limit=100`, { headers: this.headers(), signal, timeoutMs: 8000 });
    if (!Array.isArray(res?.data)) throw new Error(t('Anthropic API 응답이 아닙니다.', 'Not an Anthropic API response.'));
    return res.data.map((m: any) => m.id);
  }
}
