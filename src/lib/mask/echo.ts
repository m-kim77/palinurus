/** Values a request carried in credential headers, to hide wherever they show up again (a response echoing them). */
import { MIN_ECHO } from './body';
import { maskHeaderValue } from './header';

function toBase64(v: string): string {
  try {
    return btoa(String.fromCharCode(...new TextEncoder().encode(v)));
  } catch {
    return v;
  }
}

export function headerEchoes(headers: Record<string, string> | undefined): string[] {
  const out = new Set<string>();
  for (const [name, raw] of Object.entries(headers ?? {})) {
    const value = String(raw);
    if (maskHeaderValue(name, value) === value) continue;
    out.add(value);
    for (const part of value.split(/[;,]/)) {
      const v = part.includes('=') ? part.slice(part.indexOf('=') + 1).trim() : part.trim();
      if (v) out.add(v);
    }
    const token = /^(?:bearer|basic|digest|token)\s+(.+)$/i.exec(value)?.[1];
    if (token) out.add(token);
  }
  // A server may echo a value encoded: its URL-encoded and base64 forms are hidden too.
  const forms = [...out].flatMap((v) => [v, encodeURIComponent(v), toBase64(v)]);
  return [...new Set(forms)].filter((v) => v.length >= MIN_ECHO).sort((a, b) => b.length - a.length);
}
