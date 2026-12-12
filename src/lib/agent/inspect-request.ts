/** Text for inspect_request: the newest matching requests of a tab, masked before they are searched or cut. */
import type { NetEntry } from '../browser/network';
import { cut, entryPolicy, entryText, find, maskedPolicy, plain, shown, shownEntry, type MaskContext, type Masked, type ShownEntry } from '../mask';

const STATIC_TYPES = ['Image', 'Font', 'Stylesheet', 'Media', 'Script'];
const MATCH_LIMIT = 3;
const BODY_CHARS = 1500;
const HEADER_CHARS = 200;
const REQUEST_HEADERS = ['content-type', 'authorization', 'cookie', 'referer'];
const RESPONSE_HEADERS = ['content-type', 'location', 'set-cookie', 'cache-control'];

function matches(e: ShownEntry, q: string): boolean {
  if (!q) return true;
  return find(e.url as Masked, q) || e.method.toLowerCase() === q || String(e.status) === q || (q === 'error' && (!!e.failed || (e.status ?? 0) >= 400));
}

function pick(h: Record<string, string> | undefined, names: readonly string[]): string {
  return Object.entries(h ?? {})
    .filter(([k]) => names.includes(k.toLowerCase()))
    .map(([k, v]) => `${k}: ${v.slice(0, HEADER_CHARS)}`)
    .join('\n');
}

function bodyText(text: string | undefined, b64?: boolean): string {
  if (text == null) return '';
  if (b64) return `(binary, ${text.length} base64 chars)`;
  return cut(text as Masked, BODY_CHARS);
}

function describe(e: NetEntry): string {
  const lines = [
    `${e.method} ${e.url}`,
    `Status: ${e.failed ? `FAILED ${e.errorText ?? ''}` : `${e.status ?? 'pending'} ${e.statusText ?? ''}`.trim()}${e.actionLabel ? ` (during: ${e.actionLabel})` : ''}`,
  ];
  const reqH = pick(e.requestHeaders, REQUEST_HEADERS);
  if (reqH) lines.push('Request headers:', reqH);
  if (e.postData) lines.push('Request body:', bodyText(e.postData));
  const resH = pick(e.responseHeaders, RESPONSE_HEADERS);
  if (resH) lines.push('Response headers:', resH);
  if (e.responseBody != null) lines.push('Response body:', bodyText(e.responseBody, e.responseBodyBase64) || '(empty)');
  else if (e.bodyNote) lines.push(`Response body: ${e.bodyNote}`);
  return lines.join('\n');
}

/** The newest requests of the tab that match `query` (address part, method, status or "error"), described. */
export function inspectRequestText(entries: readonly NetEntry[], tabId: number, query: string, ctx: MaskContext): Masked {
  const q = query.trim().toLowerCase();
  const found: Masked[] = [];
  for (let i = entries.length - 1; i >= 0 && found.length < MATCH_LIMIT; i--) {
    const e = entries[i];
    if (e.tabId !== tabId || STATIC_TYPES.includes(e.resourceType)) continue;
    const s = shownEntry(e, entryPolicy(e, ctx));
    if (matches(s, q)) found.push(entryText(s, describe));
  }
  if (found.length) return found.join('\n\n---\n\n') as Masked;
  const asked = q ? ` for "${shown('text', query.trim(), maskedPolicy(ctx))}"` : '';
  return plain(`No matching requests${asked} recorded for this tab (the network log only covers actions made while this panel was open).`);
}
