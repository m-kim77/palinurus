import type { ChatDelta, ChatMessage, ChatResult, LLMClient, ModelStatus, ProviderConfig, ToolCall, ToolDef } from './types';
import { LLMError } from './types';
import { depth, THINKING_BUDGET, thinkingOf } from './thinking';
import { CHAT_TIMEOUT_MS, errorText, extractTextToolCalls, fetchJson, genId, isLocalUrl, iterSseEvents, MAX_OUTPUT_TOKENS, parseArgs, STREAM_IDLE_TIMEOUT_MS, stripThink, ThinkStreamSplitter, trimSlash, withIdleFetch } from './util';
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
    outputTokens: body?.usage?.completion_tokens,
    truncated: body?.choices?.[0]?.finish_reason === 'length' || undefined,
  };
}

/** Parses an OpenAI-compatible SSE stream into the same ChatResult as parseOpenAIResponse. */
export async function parseOpenAIStream(
  body: ReadableStream<Uint8Array>,
  onDelta?: (delta: ChatDelta) => void,
  startMs = Date.now(),
  onActivity?: () => void,
): Promise<{ result: ChatResult; model?: string }> {
  let rawContent = '';
  let rawReasoning = '';
  let promptTokens: number | undefined;
  let outputTokens: number | undefined;
  let model: string | undefined;
  let firstTokenAt: number | undefined;
  const markFirst = () => {
    if (firstTokenAt == null) firstTokenAt = Date.now();
  };
  const tools = new Map<number, { id: string; name: string; args: string }>();
  /** Server index → slot, for servers that send parallel calls under one index with distinct ids. */
  const moved = new Map<number, number>();
  let lastToolIdx: number | undefined;
  let sawDone = false;
  let finishReason: string | undefined;
  const splitter = new ThinkStreamSplitter((d) => {
    markFirst();
    onDelta?.(d);
  });

  for await (const ev of iterSseEvents(body, onActivity)) {
    const payload = ev.data.trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      sawDone = true;
      break;
    }
    let chunk: any;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    if (chunk?.error) throw new LLMError(errorText(chunk) || 'Stream error');
    if (typeof chunk?.model === 'string' && chunk.model) model = chunk.model;
    if (chunk?.usage) {
      if (typeof chunk.usage.prompt_tokens === 'number') promptTokens = chunk.usage.prompt_tokens;
      if (typeof chunk.usage.completion_tokens === 'number') outputTokens = chunk.usage.completion_tokens;
    }
    const choice = chunk?.choices?.[0];
    if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
      sawDone = true;
      finishReason = choice.finish_reason;
    }
    const delta = choice?.delta;
    if (!delta) continue;
    const reasoning = delta.reasoning_content || delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
      markFirst();
      rawReasoning += reasoning;
      onDelta?.({ reasoning });
    }
    if (typeof delta.content === 'string' && delta.content) {
      markFirst();
      rawContent += delta.content;
      splitter.push(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        markFirst();
        let idx: number;
        if (typeof tc.index === 'number') {
          idx = moved.get(tc.index) ?? tc.index;
          const taken = tools.get(idx)?.id;
          if (taken && typeof tc.id === 'string' && tc.id && tc.id !== taken) {
            // A new call reusing the index: its own slot, and the index's id-less fragments follow it.
            idx = Math.max(...tools.keys()) + 1;
            moved.set(tc.index, idx);
          }
        } else if (typeof tc.id === 'string' && tc.id) {
          const existing = [...tools.entries()].find(([, v]) => v.id === tc.id);
          idx = existing ? existing[0] : tools.size;
        } else if (lastToolIdx != null && tools.has(lastToolIdx)) {
          idx = lastToolIdx;
        } else {
          idx = tools.size;
        }
        let cur = tools.get(idx);
        if (!cur) {
          cur = { id: '', name: '', args: '' };
          tools.set(idx, cur);
        }
        lastToolIdx = idx;
        if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
        if (typeof tc.function?.name === 'string' && tc.function.name) cur.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments;
      }
    }
  }
  splitter.flush();
  if (!sawDone) throw new LLMError('stream ended early');

  const stripped = stripThink(rawContent);
  const text = extractTextToolCalls(stripped.content);
  const toolCalls: ToolCall[] = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => ({ id: c.id || genId(), name: c.name, arguments: parseArgs(c.args) }));
  if (!toolCalls.length) for (const c of text.calls) toolCalls.push({ id: genId(), ...c });
  const now = Date.now();
  const ttftMs = firstTokenAt != null ? Math.max(0, firstTokenAt - startMs) : undefined;
  const evalMs = firstTokenAt != null ? Math.max(1, now - firstTokenAt) : undefined;
  return {
    model,
    result: {
      content: text.content,
      toolCalls,
      reasoning: rawReasoning || stripped.reasoning,
      promptTokens,
      outputTokens,
      ttftMs,
      evalMs,
      truncated: finishReason === 'length' || undefined,
    },
  };
}

/**
 * Unsloth Studio lists speech, TTS, audio and image/video generation models in /v1/models
 * too, each with a `task`; chat models carry none (or a chat-like one on other servers).
 */
const CHAT_TASK = /text-generation|chat|conversational|image-text-to-text/i;

const chatEntries = (body: any): any[] =>
  (Array.isArray(body?.data) ? body.data : []).filter((m: any) => m?.id && !(typeof m.task === 'string' && m.task && !CHAT_TASK.test(m.task)));

/** Unsloth Studio marks each entry `loaded` (and `status.value`, for Open WebUI). */
const isLoadedEntry = (m: any) => m?.loaded === true || m?.status?.value === 'loaded';

/**
 * Model ids from a /v1/models reply: chat models only, the ones the server has
 * loaded first (Unsloth Studio marks them `loaded`; it also lists every
 * downloaded model), then by name. The first entry is what a new connection picks.
 */
export function parseModelList(body: any): string[] {
  return chatEntries(body)
    .sort((a, b) => Number(isLoadedEntry(b)) - Number(isLoadedEntry(a)) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0))
    .map((m) => String(m.id));
}

/** The loaded chat models of a /v1/models reply, or null when its entries carry no residency. */
export function parseLoadedModels(body: any): string[] | null {
  const entries = chatEntries(body);
  if (!entries.some((m) => typeof m.loaded === 'boolean' || typeof m.status?.value === 'string')) return null;
  return parseModelList({ data: entries.filter(isLoadedEntry) });
}

/** LM Studio's embedding-only models: they cannot chat. */
export function parseLMStudioEmbeddings(body: any): string[] {
  return (Array.isArray(body?.data) ? body.data : []).filter((m: any) => m?.id && m.type === 'embeddings').map((m: any) => String(m.id));
}

/** Unsloth Studio's /api/inference/loaded-models: only what is in memory, every entry loaded. */
export function parseUnslothLoaded(body: any): string[] | null {
  if (!Array.isArray(body?.data)) return null;
  return body.data.filter((m: any) => typeof m?.id === 'string' && m.id && !m.task).map((m: any) => String(m.id));
}

/**
 * LM Studio's own /api/v0/models: every downloaded model with `state` "loaded" / "not-loaded"
 * and `type` llm / vlm / embeddings. Its /v1/models lists them all without saying which is loaded.
 */
export function parseLMStudioLoaded(body: any): string[] | null {
  const entries: any[] = Array.isArray(body?.data) ? body.data : [];
  if (!entries.some((m) => typeof m?.state === 'string')) return null;
  return entries.filter((m) => m?.id && m.state === 'loaded' && m.type !== 'embeddings').map((m) => String(m.id));
}

/**
 * The thinking setting in the dialect of the server behind an OpenAI-compatible endpoint.
 * Fields a server refuses are dropped one at a time (THINKING_FIELDS), so sending a field a
 * model does not know costs one retry, once.
 */
export function thinkingFields(cfg: ProviderConfig, local: boolean): Record<string, unknown> {
  const thinking = thinkingOf(cfg);
  if (thinking == null) return {};
  const base = cfg.baseUrl;
  if (local) {
    // llama.cpp, vLLM and Unsloth Studio pass chat_template_kwargs to the model's template:
    // enable_thinking is the switch of Qwen, DeepSeek, GLM and others; templates with levels
    // (gpt-oss) read reasoning_effort there. LM Studio reads the top-level reasoning_effort,
    // and only "none" stops some models (Gemma 4 kept thinking with the template switch off).
    if (thinking === 'off') return { chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' };
    const level = depth(thinking, 'high');
    return level
      ? { chat_template_kwargs: { enable_thinking: true, reasoning_effort: level }, reasoning_effort: level }
      : { chat_template_kwargs: { enable_thinking: true } };
  }
  if (/dashscope|aliyuncs|qwencloud/i.test(base)) {
    // Alibaba Cloud's Qwen: an on/off switch and a cap on thinking tokens instead of levels.
    if (thinking === 'off') return { enable_thinking: false };
    const level = depth(thinking, 'max');
    const budget = level && THINKING_BUDGET[level];
    return { enable_thinking: true, ...(budget ? { thinking_budget: budget } : {}) };
  }
  // OpenAI goes up to xhigh; Gemini, Grok, Groq and the rest stop at high.
  const top = base.includes('api.openai.com') || base.includes('openrouter.ai') ? 'xhigh' : 'high';
  if (base.includes('openrouter.ai')) {
    if (thinking === 'on') return { reasoning: { enabled: true } };
    return { reasoning: { effort: thinking === 'off' ? 'none' : depth(thinking, top) } };
  }
  if (thinking === 'on') return {};
  return { reasoning_effort: thinking === 'off' ? 'none' : depth(thinking, top) };
}

/** Thinking fields a server may refuse with a 400, in the order to drop them, with how the error names them. */
const THINKING_FIELDS: [field: string, refusal: RegExp][] = [
  ['reasoning_effort', /reasoning/i],
  ['reasoning', /reasoning/i],
  ['thinking_budget', /budget/i],
  ['enable_thinking', /thinking/i],
  ['chat_template_kwargs', /chat_template_kwargs|template/i],
];

/** "baseUrl|model|field|value" combinations refused once; later calls leave the field out. */
const refusedThinking = new Set<string>();

/** "baseUrl|model" pairs the server refused to switch to; later calls go straight to its loaded model. */
const servedByLoaded = new Set<string>();
const refusedStream = new Set<string>();
const refusedStreamOptions = new Set<string>();

/**
 * Unsloth Studio's answer when the request names a model it hasn't loaded and "Switch model by
 * request" is off: 404 {error: {code: "model_not_found", param: "model"}}. Only that code counts —
 * vLLM's "model does not exist" (a typo, a missing LoRA adapter) must stay an error.
 */
function isModelNotLoaded(e: LLMError): boolean {
  return e.status === 404 && (e.code === 'model_not_found' || e.param === 'model' || /\bmodel not found\b/i.test(e.message));
}

export class OpenAIClient implements LLMClient {
  constructor(private cfg: ProviderConfig) {}

  private headers() {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) h.Authorization = `Bearer ${this.cfg.apiKey}`;
    if (this.cfg.baseUrl.includes('openrouter.ai')) {
      h['X-Title'] = 'Palinurus';
    }
    return h;
  }

  async chat(messages: ChatMessage[], tools: ToolDef[], signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult> {
    const local = isLocalUrl(this.cfg.baseUrl);
    const fallbackKey = `${trimSlash(this.cfg.baseUrl)}|${this.cfg.model}`;
    const wantStream = !!onDelta && !refusedStream.has(fallbackKey);
    const body: any = {
      model: this.cfg.model,
      // Local servers' templates may want the thinking of earlier turns back; cloud APIs would reject the field.
      messages: toOpenAIMessages(messages, { reasoning: local }),
      stream: wantStream,
    };
    if (wantStream && !refusedStreamOptions.has(fallbackKey)) body.stream_options = { include_usage: true };
    if (tools.length) body.tools = toOpenAITools(tools);
    if (this.cfg.temperature != null) body.temperature = this.cfg.temperature;
    Object.assign(body, thinkingFields(this.cfg, local));
    const refusalKey = (field: string) => `${fallbackKey}|${field}|${JSON.stringify(body[field])}`;
    for (const [field] of THINKING_FIELDS) if (field in body && refusedThinking.has(refusalKey(field))) delete body[field];
    if (local) body.max_tokens = MAX_OUTPUT_TOKENS;
    const post = () => {
      const startMs = Date.now();
      return withIdleFetch(
        `${trimSlash(this.cfg.baseUrl)}/chat/completions`,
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
            return parseOpenAIStream(res.body, onDelta, startMs, touch);
          }
          const text = await res.text();
          const json = text ? JSON.parse(text) : undefined;
          return { result: parseOpenAIResponse(json), model: typeof json?.model === 'string' ? json.model : undefined };
        },
      );
    };
    let fellBack = false;
    if (local && body.model && servedByLoaded.has(fallbackKey)) {
      delete body.model;
      fellBack = true;
    }
    let out: { result: ChatResult; model?: string };
    for (let attempt = 0; ; attempt++) {
      try {
        out = await post();
        break;
      } catch (e) {
        if (!(e instanceof LLMError) || attempt >= 6) throw e;
        const refused = e.status === 400 ? THINKING_FIELDS.find(([f, re]) => f in body && re.test(e.message)) : undefined;
        if (refused) {
          // Servers that only know low/medium/high (vLLM) reject "none", models without reasoning
          // reject the field, thinking-only models reject turning it off: ask again without
          // that field, and remember (per value: a server that refused "none" may take "high").
          refusedThinking.add(refusalKey(refused[0]));
          delete body[refused[0]];
        } else if (e.status === 400 && 'stream_options' in body && /stream_options|include_usage/i.test(e.message)) {
          refusedStreamOptions.add(fallbackKey);
          delete body.stream_options;
        } else if (e.status === 400 && body.stream && /stream/i.test(e.message)) {
          refusedStream.add(fallbackKey);
          body.stream = false;
          delete body.stream_options;
        } else if (local && body.model && isModelNotLoaded(e)) {
          // Unsloth Studio serves only its loaded model unless "Switch model by request" is on;
          // with no model named it uses the loaded one. Remember, so the next call skips the 404.
          delete body.model;
          fellBack = true;
        } else if (local && e.status === 400 && /no model loaded/i.test(e.message)) {
          throw new LLMError(
            t(`서버에 올라간 모델이 없습니다. Unsloth Studio 등에서 모델을 Load 하세요. (${e.message})`, `No model is loaded on the server. Load one (e.g. in Unsloth Studio). (${e.message})`),
            400,
            e.code,
            e.param,
          );
        } else throw e;
      }
    }
    if (fellBack) servedByLoaded.add(fallbackKey);
    const { result } = out;
    if (fellBack) result.servedModel = out.model || t('서버에 올라간 모델', 'the loaded model');
    return result;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await fetchJson(`${trimSlash(this.cfg.baseUrl)}/models`, { headers: this.headers(), signal, timeoutMs: 8000 });
    if (!Array.isArray(res?.data)) throw new LLMError(t(`${this.cfg.baseUrl} 는 OpenAI 호환 API 응답이 아닙니다. 주소(보통 …/v1로 끝남)를 확인하세요.`, `${this.cfg.baseUrl} did not return an OpenAI-compatible response. Check the address (it usually ends in /v1).`));
    return parseModelList(res);
  }

  async modelStatus(signal?: AbortSignal): Promise<ModelStatus> {
    const base = trimSlash(this.cfg.baseUrl);
    const local = isLocalUrl(base) && /\/v1$/.test(base);
    const root = base.replace(/\/v1$/, '');
    const get = (url: string, timeoutMs: number) => fetchJson(url, { headers: this.headers(), signal, timeoutMs });
    // Unsloth Studio's /v1/models scans every model folder on disk and can take many seconds;
    // its /api/inference/loaded-models answers from memory (an inference-only key may call it).
    const [listed, resident] = await Promise.allSettled([
      get(`${base}/models`, 10_000),
      local ? get(`${root}/api/inference/loaded-models`, 4000).then(parseUnslothLoaded) : Promise.resolve(null),
    ]);
    const fromStudio = resident.status === 'fulfilled' ? resident.value : null;
    if (listed.status === 'rejected') {
      // The loaded model is all a run needs; without it, report why the server could not be read.
      if (fromStudio) return { models: fromStudio, loaded: fromStudio };
      throw listed.reason;
    }
    let models = parseModelList(listed.value);
    let loaded = fromStudio ?? parseLoadedModels(listed.value);
    if (loaded == null && local) {
      // LM Studio says what is loaded (and which models only make embeddings) only in its own API.
      const v0 = await get(`${root}/api/v0/models`, 3000).catch(() => null);
      loaded = parseLMStudioLoaded(v0);
      if (loaded) {
        const embeddings = new Set(parseLMStudioEmbeddings(v0));
        models = models.filter((m) => !embeddings.has(m));
      }
    }
    if (loaded?.length) models = [...loaded, ...models.filter((m) => !loaded!.includes(m))];
    return { models, loaded };
  }
}
