/**
 * Resend: a request the user edits and sends again from the panel. It is sent by the panel itself
 * (not by the page), so it needs no tab; the headers a page script may not set (Cookie,
 * User-Agent, Referer …) are put on by a one-request declarativeNetRequest rule.
 * For the person at the panel only: no tool of the model or of MCP reaches this.
 */
import { t } from '../i18n';

export interface ResendDraft {
  method: string;
  url: string;
  /** One "Name: value" per line. */
  headers: string;
  body: string;
}

export interface Header {
  name: string;
  value: string;
}

export interface ResendPlan {
  method: string;
  url: string;
  /** Headers fetch sends as given. */
  fetchHeaders: [string, string][];
  /** Headers fetch refuses or overwrites: set by the rule instead. */
  ruleHeaders: Header[];
  body?: string;
  /** What was left out or changed, in words for the user. */
  notes: string[];
}

/** Rule 1 strips Origin from the extension's own requests, rule 2 is the fixed headers. */
export const RESEND_RULE_ID = 3;
export const RESEND_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Written by the browser from the address and the body; a value given here could only break the request. */
const BROWSER_OWNED = /^(?:host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|expect|proxy-.*)$/i;
/** Refused or overwritten by fetch, so they travel through the rule. */
const NEEDS_RULE = /^(?:cookie|cookie2|set-cookie|user-agent|referer|origin|accept-encoding|accept-charset|access-control-request-.*|date|dnt|via|sec-.*)$/i;
const BODYLESS = ['GET', 'HEAD'];

/** Header lines as headers; `error` names the first line that is not one. */
export function parseHeaderLines(text: string): { headers: Header[]; error?: string } {
  const headers: Header[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    const at = line.indexOf(':', line.startsWith(':') ? 1 : 0);
    const name = at > 0 ? line.slice(0, at).trim() : '';
    const value = at > 0 ? line.slice(at + 1).trim() : '';
    if (!HEADER_NAME_RE.test(name) || /[\r\n\0]/.test(value)) return { headers, error: t(`헤더로 읽을 수 없는 줄입니다: ${line.trim()}`, `This line is not a header: ${line.trim()}`) };
    headers.push({ name, value });
  }
  return { headers };
}

export const headerLines = (headers: readonly Header[]): string => headers.map((h) => `${h.name}: ${h.value}`).join('\n');

/** The editor filled from a recorded request. */
export function draftFromEntry(entry: { method: string; url: string; requestHeaders: Record<string, string>; postData?: string }): ResendDraft {
  const headers = Object.entries(entry.requestHeaders)
    .filter(([name]) => !name.startsWith(':') && !BROWSER_OWNED.test(name))
    .map(([name, value]) => ({ name, value }));
  return { method: entry.method.toUpperCase(), url: entry.url, headers: headerLines(headers), body: entry.postData ?? '' };
}

/** What will really be sent for this draft, or why it cannot be sent. */
export function planResend(draft: ResendDraft): { ok: true; plan: ResendPlan } | { ok: false; error: string } {
  const method = draft.method.trim().toUpperCase();
  if (!RESEND_METHODS.includes(method)) return { ok: false, error: t(`보낼 수 없는 메서드입니다: ${draft.method}`, `This method cannot be sent: ${draft.method}`) };
  let url: URL;
  try {
    url = new URL(draft.url.trim());
  } catch {
    return { ok: false, error: t('주소를 읽을 수 없습니다. https:// 로 시작하는 전체 주소를 적으세요.', 'The address cannot be read. Write a full address starting with https://.') };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, error: t('http, https 주소로만 보낼 수 있습니다.', 'Only http and https addresses can be sent to.') };
  if (/[\r\0]/.test(draft.headers.replace(/\r\n/g, '\n'))) return { ok: false, error: t('헤더에 쓸 수 없는 문자가 있습니다.', 'The headers hold a character that cannot be sent.') };
  const parsed = parseHeaderLines(draft.headers);
  if (parsed.error) return { ok: false, error: parsed.error };

  const owned = parsed.headers.filter((h) => BROWSER_OWNED.test(h.name));
  const sendable = parsed.headers.filter((h) => !BROWSER_OWNED.test(h.name));
  const notes: string[] = [];
  if (owned.length) notes.push(t(`브라우저가 직접 정하는 헤더는 보내지 않았습니다: ${owned.map((h) => h.name).join(', ')}`, `Headers the browser writes itself were left out: ${owned.map((h) => h.name).join(', ')}`));
  const hasBody = !!draft.body && !BODYLESS.includes(method);
  if (draft.body && !hasBody) notes.push(t(`${method} 요청에는 본문을 보내지 않습니다.`, `A ${method} request is sent without a body.`));
  url.hash = '';
  return {
    ok: true,
    plan: {
      method,
      url: url.href,
      fetchHeaders: sendable.filter((h) => !NEEDS_RULE.test(h.name)).map((h) => [h.name, h.value]),
      ruleHeaders: sendable.filter((h) => NEEDS_RULE.test(h.name)),
      body: hasBody ? draft.body : undefined,
      notes,
    },
  };
}

/** A declarativeNetRequest urlFilter for exactly this address: anchored at both ends, its filter characters widened to "any". */
export function resendUrlFilter(url: string): string {
  return `|${url.replace(/[*^|]/g, '*')}|`;
}

export interface ResendRule {
  id: number;
  priority: number;
  action: { type: 'modifyHeaders'; requestHeaders: { header: string; operation: 'set'; value: string }[] };
  condition: { urlFilter: string; isUrlFilterCaseSensitive: true; initiatorDomains: string[]; requestMethods: string[]; resourceTypes: string[] };
}

/** The rule that carries the plan's rule headers, or null when it has none. Only this address, this method, and requests of the extension itself. */
export function buildResendRule(plan: ResendPlan, extensionId: string): ResendRule | null {
  if (!plan.ruleHeaders.length) return null;
  return {
    id: RESEND_RULE_ID,
    // Above the rule that strips Origin from the extension's requests: an Origin written in the editor is kept.
    priority: 2,
    action: { type: 'modifyHeaders', requestHeaders: plan.ruleHeaders.map((h) => ({ header: h.name, operation: 'set', value: h.value })) },
    condition: { urlFilter: resendUrlFilter(plan.url), isUrlFilterCaseSensitive: true, initiatorDomains: [extensionId], requestMethods: [plan.method.toLowerCase()], resourceTypes: ['xmlhttprequest'] },
  };
}

/** Headers that carry a login or a key. */
export const CREDENTIAL_HEADER = /^(?:cookie|authorization|proxy-authorization|[\w-]*(?:token|api-?key|secret|session|csrf|xsrf|auth)[\w-]*)$/i;

function originOf(url: string): string {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return '';
  }
}

/**
 * The names of the login headers that would go to a site other than the one they were recorded
 * on (the editor was filled from a request to `recordedUrl`, then the address was changed).
 * Empty when there is nothing to warn about.
 */
export function strayCredentials(draft: ResendDraft, recordedUrl: string | undefined): string[] {
  const from = recordedUrl ? originOf(recordedUrl) : '';
  const to = originOf(draft.url);
  if (!from || !to || from === to) return [];
  return parseHeaderLines(draft.headers)
    .headers.map((h) => h.name)
    .filter((name) => CREDENTIAL_HEADER.test(name));
}
