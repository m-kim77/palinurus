import type { ChatMessage, ChatResult, LLMClient, ModelStatus, ProviderConfig, ToolDef } from './types';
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

/** "baseUrl|model|value" combinations that refused the reasoning setting; later calls leave it out. */
const noReasoning = new Set<string>();

/** "baseUrl|model" pairs the server refused to switch to; later calls go straight to its loaded model. */
const servedByLoaded = new Set<string>();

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
    else if (this.cfg.effort) {
      // OpenAI-style APIs stop at xhigh (most at high); a value they don't take is dropped below.
      const effort = this.cfg.effort === 'max' ? 'xhigh' : this.cfg.effort;
      if (this.cfg.baseUrl.includes('openrouter.ai')) body.reasoning = { effort };
      else body.reasoning_effort = effort;
    }
    const fallbackKey = `${trimSlash(this.cfg.baseUrl)}|${this.cfg.model}`;
    // Per value: a server that refused "none" may still take "high".
    const reasoningKey = `${fallbackKey}|${JSON.stringify(body.reasoning_effort ?? body.reasoning ?? null)}`;
    if (noReasoning.has(reasoningKey)) {
      delete body.reasoning_effort;
      delete body.reasoning;
    }
    if (local) body.max_tokens = MAX_OUTPUT_TOKENS;
    const post = () =>
      fetchJson(`${trimSlash(this.cfg.baseUrl)}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
        timeoutMs: CHAT_TIMEOUT_MS,
      });
    let fellBack = false;
    if (local && body.model && servedByLoaded.has(fallbackKey)) {
      delete body.model;
      fellBack = true;
    }
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await post();
        break;
      } catch (e) {
        if (!(e instanceof LLMError) || attempt >= 2) throw e;
        if (e.status === 400 && (body.reasoning_effort || body.reasoning) && /reasoning/i.test(e.message)) {
          // Servers that only know low/medium/high (vLLM) reject "none", models without reasoning
          // reject the field, older ones reject xhigh: ask again without it, and remember.
          delete body.reasoning_effort;
          delete body.reasoning;
          noReasoning.add(reasoningKey);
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
    const result = parseOpenAIResponse(res);
    if (fellBack) result.servedModel = typeof res?.model === 'string' && res.model ? res.model : t('서버에 올라간 모델', 'the loaded model');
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
