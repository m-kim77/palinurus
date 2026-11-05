import { LLMError } from './types';

export function trimSlash(url: string) {
  return url.replace(/\/+$/, '');
}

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

/** Removes <think>…</think> blocks some local models put in the content. */
export function stripThink(text: string): { content: string; reasoning?: string } {
  const parts: string[] = [];
  const content = text
    .replace(/<think>([\s\S]*?)(<\/think>|$)/g, (_m, inner: string) => {
      parts.push(inner.trim());
      return '';
    })
    .trim();
  return { content, reasoning: parts.length ? parts.join('\n') : undefined };
}

export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : { value: v };
  } catch {
    // Some small models emit single quotes or trailing commas.
    try {
      return JSON.parse(raw.replace(/'/g, '"').replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return { _raw: raw };
    }
  }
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
      const msg =
        (body as { error?: { message?: string } | string })?.error &&
        (typeof (body as { error: unknown }).error === 'string'
          ? (body as { error: string }).error
          : (body as { error: { message?: string } }).error.message);
      throw new LLMError(`HTTP ${res.status}: ${msg || text.slice(0, 300) || res.statusText}`, res.status);
    }
    return body as any;
  } catch (e) {
    if (e instanceof LLMError) throw e;
    if (signal?.aborted) throw new LLMError('중단됨');
    if (ctrl.signal.aborted) throw new LLMError(`시간 초과: ${url}`);
    throw new LLMError(`연결 실패: ${url} (${(e as Error).message}). 서버가 켜져 있는지 확인하세요.`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
