import { LLMError, type ChatDelta } from './types';
import { t } from '../i18n';

export function trimSlash(url: string) {
  return url.replace(/\/+$/, '');
}

/**
 * Timeout before the first byte arrives (and total timeout for non-streaming res.text() requests).
 * Local models loading a large prompt can take several minutes before emitting the first token.
 */
export const CHAT_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Idle timeout once streaming bytes start arriving: aborts if the stream goes silent for this long.
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000;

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

/** True when parseArgs could not read the arguments as JSON (they are kept as { _raw }): the call must not run. */
export function argsUnparsed(args: Record<string, unknown>): boolean {
  return typeof args._raw === 'string' && Object.keys(args).length === 1;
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

function partialTagSuffix(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1);
  for (let len = max; len >= 1; len--) {
    if (s.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

/**
 * Splits streamed content into answer text and <think>…</think> reasoning deltas,
 * even when opening or closing tags span chunk boundaries.
 */
export class ThinkStreamSplitter {
  private inThink = false;
  private pending = '';
  constructor(private emit: (d: ChatDelta) => void) {}

  push(chunk: string) {
    if (!chunk) return;
    this.pending += chunk;
    for (;;) {
      if (!this.inThink) {
        const open = this.pending.indexOf('<think>');
        const close = this.pending.indexOf('</think>');
        if (close >= 0 && (open < 0 || close < open)) {
          // Template opened <think> in prompt: drop the stray closing tag from preview.
          if (close > 0) this.emit({ reasoning: this.pending.slice(0, close) });
          this.pending = this.pending.slice(close + '</think>'.length);
          continue;
        }
        if (open >= 0) {
          if (open > 0) this.emit({ text: this.pending.slice(0, open) });
          this.pending = this.pending.slice(open + '<think>'.length);
          this.inThink = true;
          continue;
        }
        const keep = Math.max(partialTagSuffix(this.pending, '<think>'), partialTagSuffix(this.pending, '</think>'));
        const safe = this.pending.length - keep;
        if (safe > 0) {
          this.emit({ text: this.pending.slice(0, safe) });
          this.pending = this.pending.slice(safe);
        }
        break;
      } else {
        const close = this.pending.indexOf('</think>');
        if (close >= 0) {
          if (close > 0) this.emit({ reasoning: this.pending.slice(0, close) });
          this.pending = this.pending.slice(close + '</think>'.length);
          this.inThink = false;
          continue;
        }
        const keep = partialTagSuffix(this.pending, '</think>');
        const safe = this.pending.length - keep;
        if (safe > 0) {
          this.emit({ reasoning: this.pending.slice(0, safe) });
          this.pending = this.pending.slice(safe);
        }
        break;
      }
    }
  }

  flush() {
    if (!this.pending) return;
    this.emit(this.inThink ? { reasoning: this.pending } : { text: this.pending });
    this.pending = '';
  }
}

/** Yields decoded UTF-8 lines from a ReadableStream regardless of chunk boundaries. */
export async function* iterStreamLines(body: ReadableStream<Uint8Array>, onActivity?: () => void): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value?.byteLength) {
        onActivity?.();
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          let line = buf.slice(0, nl);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          buf = buf.slice(nl + 1);
          yield line;
        }
      }
      if (done) {
        finished = true;
        break;
      }
    }
    buf += decoder.decode();
    if (buf.length) {
      yield buf.endsWith('\r') ? buf.slice(0, -1) : buf;
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function isCompleteSseData(joined: string): boolean {
  const trimmed = joined.trim();
  if (!trimmed) return false;
  if (trimmed === '[DONE]') return true;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses a Server-Sent Events stream into events, joining multiple `data:` lines with `\n`
 * until a blank line per the SSE spec (while still supporting proxies that omit blank lines
 * between complete JSON / `[DONE]` data lines).
 */
export async function* iterSseEvents(
  body: ReadableStream<Uint8Array>,
  onActivity?: () => void,
): AsyncGenerator<{ event: string; data: string }> {
  let eventName = '';
  let dataLines: string[] = [];
  const flush = (): { event: string; data: string } | null => {
    if (!dataLines.length) {
      eventName = '';
      return null;
    }
    const ev = { event: eventName, data: dataLines.join('\n') };
    eventName = '';
    dataLines = [];
    return ev;
  };
  for await (const line of iterStreamLines(body, onActivity)) {
    if (line === '') {
      const ev = flush();
      if (ev) yield ev;
      continue;
    }
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      if (dataLines.length) {
        const ev = flush();
        if (ev) yield ev;
      }
      eventName = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      const val = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
      // If a server omits blank lines between complete JSON / [DONE] events, emit the prior event immediately.
      if (dataLines.length && isCompleteSseData(dataLines.join('\n'))) {
        const ev = flush();
        if (ev) yield ev;
      }
      dataLines.push(val);
    }
  }
  const tail = flush();
  if (tail) yield tail;
}

function buildHttpError(status: number, statusText: string, text: string): LLMError {
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  const err = (body as { error?: { code?: unknown; param?: unknown } } | undefined)?.error;
  const field = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return new LLMError(
    `HTTP ${status}: ${errorText(body) || text.slice(0, 300) || statusText}`,
    status,
    err && typeof err === 'object' ? field(err.code) : undefined,
    err && typeof err === 'object' ? field(err.param) : undefined,
  );
}

/**
 * Performs a fetch with a first-byte / total timeout (`timeoutMs`) and an optional shorter idle
 * timeout (`idleTimeoutMs`) once bytes begin arriving via `touch()`. Non-streaming callers that
 * never call `touch()` keep `timeoutMs` for the whole request.
 */
export async function withIdleFetch<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number; idleTimeoutMs?: number },
  consume: (res: Response, touch: () => void) => Promise<T>,
): Promise<T> {
  const { timeoutMs, idleTimeoutMs, signal, ...rest } = init;
  const ctrl = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number | undefined) => {
    if (!ms) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new Error('timeout'));
    }, ms);
  };
  const touch = () => arm(idleTimeoutMs ?? timeoutMs);
  const onAbort = () => ctrl.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort);
  if (signal?.aborted) ctrl.abort(signal.reason);
  arm(timeoutMs);
  try {
    const res = await fetch(url, { ...rest, signal: ctrl.signal });
    if (!res.ok) {
      const text = await res.text();
      throw buildHttpError(res.status, res.statusText, text);
    }
    return await consume(res, touch);
  } catch (e) {
    if (e instanceof LLMError) throw e;
    if (signal?.aborted) throw new LLMError(t('중단됨', 'Aborted'));
    if (timedOut || ctrl.signal.aborted) throw new LLMError(t(`시간 초과: ${url}`, `Timed out: ${url}`));
    throw new LLMError(t(`연결 실패: ${url} (${(e as Error).message}). 서버가 켜져 있는지 확인하세요.`, `Connection failed: ${url} (${(e as Error).message}). Check that the server is running.`));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function fetchJson(url: string, init: RequestInit & { timeoutMs?: number } = {}) {
  return withIdleFetch(url, init, async (res) => {
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : undefined;
    } catch {
      return text;
    }
  });
}
