import { LLMError } from './types';
import { t } from '../i18n';

export function trimSlash(url: string) {
  return url.replace(/\/+$/, '');
}

/**
 * One model call may legitimately take minutes (big model, thinking on), but a
 * server that stopped answering must not hang an unattended run forever.
 */
export const CHAT_TIMEOUT_MS = 15 * 60_000;

/**
 * Cap on generated tokens per call for local servers. Thinking models occasionally
 * run away (one 8B call went past 14 minutes); 8k tokens still leaves room for long
 * reasoning plus the answer. Cloud APIs keep their own defaults (their parameter
 * names differ per model).
 */
export const MAX_OUTPUT_TOKENS = 8192;

/** True for servers on this machine or the local network (Ollama, llama.cpp, vLLM, LM Studio, Unsloth Studio…). */
export function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return (
      h === 'localhost' ||
      h === '0.0.0.0' ||
      h === '::1' ||
      h.endsWith('.local') ||
      h.endsWith('.localhost') ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^fe80:/i.test(h) ||
      /^fc|^fd/i.test(h)
    );
  } catch {
    return false;
  }
}

// Qwen 3.5 and later are natively multimodal (Unsloth's Qwen3.8 GGUFs ship an mmproj).
export const VISION_HINT = /(vl|vision|llava|gemma3|gemma-3|gemma4|gemma-4|pixtral|minicpm-v|gpt-4o|gpt-4\.1|gpt-5|claude|gemini|qwen2\.5vl|qwen3-vl|qwen3\.[5-9]|moondream)/i;

let counter = 0;
export function genId(prefix = 'call') {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter}`;
}

/** Splits a data: URL into media type and base64 payload. */
export function parseDataUrl(dataUrl: string): { mediaType: string; data: string } {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) return { mediaType: 'image/png', data: dataUrl };
  return { mediaType: m[1], data: m[2] };
}

/**
 * Removes <think>…</think> blocks some local models put in the content. When
 * the chat template already opened the tag in the prompt, the reply starts
 * with the thoughts and only carries the closing tag (Qwen3 on servers that
 * don't split reasoning out); that leading part is reasoning too.
 */
export function stripThink(text: string): { content: string; reasoning?: string } {
  const parts: string[] = [];
  let rest = text;
  const close = rest.indexOf('</think>');
  const open = rest.indexOf('<think>');
  if (close >= 0 && (open < 0 || open > close)) {
    parts.push(rest.slice(0, close).trim());
    rest = rest.slice(close + '</think>'.length);
  }
  const content = rest
    .replace(/<think>([\s\S]*?)(<\/think>|$)/g, (_m, inner: string) => {
      parts.push(inner.trim());
      return '';
    })
    .trim();
  const reasoning = parts.filter(Boolean).join('\n');
  return { content, reasoning: reasoning || undefined };
}

/**
 * Tool calls some servers leave in the text as <tool_call>{"name":…,"arguments":…}</tool_call>
 * (llama.cpp without --jinja, template fallbacks). Returns the calls and the text without them.
 */
export function extractTextToolCalls(text: string): { content: string; calls: { name: string; arguments: Record<string, unknown> }[] } {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const content = text
    .replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (_m, inner: string) => {
      try {
        const v = JSON.parse(inner);
        const name = v?.name ?? v?.function?.name;
        if (typeof name === 'string' && name) calls.push({ name, arguments: parseArgs(v.arguments ?? v.parameters ?? v.function?.arguments ?? {}) });
      } catch {
        /* not a tool call */
      }
      return '';
    })
    .trim();
  return { content, calls };
}

export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : { value: v };
  } catch {
    // Some small models emit trailing commas, or single quotes instead of double quotes.
    try {
      return JSON.parse(raw.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      try {
        return JSON.parse(raw.replace(/'/g, '"').replace(/,\s*([}\]])/g, '$1'));
      } catch {
        return { _raw: raw };
      }
    }
  }
}

/**
 * The message in an error body: OpenAI-style {error: {message}} or {error: "…"} (Unsloth
 * Studio's /v1 too), FastAPI's {detail: "…"} / {detail: [{msg}]}, or vLLM's {message}.
 */
export function errorText(body: unknown): string | undefined {
  const b = body as { error?: unknown; detail?: unknown } | undefined;
  if (!b || typeof b !== 'object') return undefined;
  if (typeof b.error === 'string') return b.error;
  if (b.error && typeof b.error === 'object' && typeof (b.error as { message?: unknown }).message === 'string') return (b.error as { message: string }).message;
  if (typeof b.detail === 'string') return b.detail;
  // vLLM: {object: "error", message, type, code}
  if (typeof (b as { message?: unknown }).message === 'string') return (b as { message: string }).message;
  if (Array.isArray(b.detail)) {
    const parts = b.detail.map((d) => (d && typeof d === 'object' ? String((d as { msg?: unknown }).msg ?? '') : String(d))).filter(Boolean);
    if (parts.length) return parts.join('; ');
  }
  if (b.detail && typeof b.detail === 'object' && typeof (b.detail as { message?: unknown }).message === 'string') return (b.detail as { message: string }).message;
  return undefined;
}

export async function fetchJson(url: string, init: RequestInit & { timeoutMs?: number } = {}) {
  const { timeoutMs, signal, ...rest } = init;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort);
  const timer = timeoutMs ? setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs) : undefined;
  try {
    const res = await fetch(url, { ...rest, signal: ctrl.signal });
    const text = await res.text();
    let body: unknown = undefined;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    if (!res.ok) {
      const err = (body as { error?: { code?: unknown; param?: unknown } } | undefined)?.error;
      const field = (v: unknown) => (typeof v === 'string' ? v : undefined);
      throw new LLMError(
        `HTTP ${res.status}: ${errorText(body) || text.slice(0, 300) || res.statusText}`,
        res.status,
        err && typeof err === 'object' ? field(err.code) : undefined,
        err && typeof err === 'object' ? field(err.param) : undefined,
      );
    }
    return body as any;
  } catch (e) {
    if (e instanceof LLMError) throw e;
    if (signal?.aborted) throw new LLMError(t('중단됨', 'Aborted'));
    if (ctrl.signal.aborted) throw new LLMError(t(`시간 초과: ${url}`, `Timed out: ${url}`));
    throw new LLMError(t(`연결 실패: ${url} (${(e as Error).message}). 서버가 켜져 있는지 확인하세요.`, `Connection failed: ${url} (${(e as Error).message}). Check that the server is running.`));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
