/**
 * Intercept: requests of one site are held before they leave, for the user to change, send or
 * drop. What may be held is decided here: a scope naming one site is required, since a held
 * request stalls the page. For the person at the panel only: no tool of the model reaches this.
 */
import { PRACTICE_HOST } from '../aptitude/practice';
import { scopeHost } from '../browser/fixed-headers';
import { t } from '../i18n';
import { headerLines, parseHeaderLines, type Header } from '../resend/request';

export type InterceptKind = 'xhr' | 'document' | 'other';

export interface InterceptConfig {
  /** The one site whose requests are held (subdomains included), optionally with a port. Required. */
  scope: string;
  kinds: InterceptKind[];
  /** A request waiting this long goes out unchanged; 0 waits for the user for ever. */
  autoPassSec: number;
}

export const AUTO_PASS_CHOICES = [10, 30, 60, 0];
export const DEFAULT_INTERCEPT: InterceptConfig = { scope: '', kinds: ['xhr'], autoPassSec: 30 };

const KIND_TYPES: Record<InterceptKind, string[]> = {
  xhr: ['XHR', 'Fetch'],
  document: ['Document'],
  other: ['Script', 'Stylesheet', 'Image', 'Font', 'Media', 'Other'],
};

export interface PausedRequest {
  /** The id the browser gave the held request. */
  id: string;
  tabId: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  /** False when the request has a body the browser did not hand over (too large): it goes out as it is. */
  bodyKnown: boolean;
  resourceType: string;
  pausedAt: number;
}

/** What the user may change before a held request goes out. */
export interface RequestEdit {
  method: string;
  url: string;
  /** One "Name: value" per line. */
  headers: string;
  body: string;
}

const PRACTICE_REFUSAL = () => t('적성 테스트의 연습 페이지는 가로챌 수 없습니다.', 'The practice pages of the aptitude test cannot be intercepted.');

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** What stops interception from being switched on, in words for the user; null when it may. */
export function checkIntercept(cfg: InterceptConfig, tabUrl?: string): string | null {
  // The practice tab answers its pages through the same browser feature; a second user would break the test.
  if (tabUrl && hostnameOf(tabUrl) === PRACTICE_HOST) return PRACTICE_REFUSAL();
  if (!cfg.scope.trim()) return t('범위(사이트)를 적어야 합니다. 예: api.example.com', 'A scope (site) is required, e.g. api.example.com');
  const host = scopeHost(cfg.scope);
  if (!host) return t('범위는 사이트 하나여야 합니다. 예: api.example.com 또는 localhost:3000', 'The scope must be one site, e.g. api.example.com or localhost:3000');
  if (host.replace(/^\*\./, '').split(':')[0] === PRACTICE_HOST) return PRACTICE_REFUSAL();
  if (!cfg.kinds.length) return t('가로챌 요청 종류를 하나 이상 고르세요.', 'Choose at least one kind of request to intercept.');
  return null;
}

export interface FetchPattern {
  urlPattern: string;
  resourceType: string;
  requestStage: 'Request';
}

/** The patterns handed to the browser. They are a first sieve only: inScope decides on the real host. */
export function interceptPatterns(cfg: InterceptConfig): FetchPattern[] {
  const scope = scopeHost(cfg.scope);
  if (!scope) return [];
  const [host, port] = scope.split(':');
  // Without a port in the scope, any port of the site.
  const hosts = port ? [`${host}:${port}`, `*.${host}:${port}`] : [host, `*.${host}`, `${host}:*`, `*.${host}:*`];
  const types = [...new Set(cfg.kinds.flatMap((k) => KIND_TYPES[k] ?? []))];
  return ['http', 'https'].flatMap((scheme) => hosts.flatMap((h) => types.map((resourceType) => ({ urlPattern: `${scheme}://${h}/*`, resourceType, requestStage: 'Request' as const }))));
}

/** Whether an address is on the scope's site, by its real host (and port, when the scope names one). */
export function inScope(url: string, scopeText: string): boolean {
  const scope = scopeHost(scopeText);
  if (!scope) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const [host, port] = scope.split(':');
  const name = u.hostname.toLowerCase().replace(/\.$/, '');
  if (name !== host && !name.endsWith(`.${host}`)) return false;
  return !port || (u.port || (u.protocol === 'https:' ? '443' : '80')) === port;
}

const headersOf = (p: PausedRequest): Header[] => Object.entries(p.headers).map(([name, value]) => ({ name, value }));

/** The editor filled with a held request as it is. */
export function editOf(p: PausedRequest): RequestEdit {
  return { method: p.method, url: p.url, headers: headerLines(headersOf(p)), body: p.body };
}

const toBase64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

export interface ContinueParams {
  requestId: string;
  url?: string;
  method?: string;
  headers?: Header[];
  postData?: string;
}

/** The browser command that lets a held request go, carrying only what the user changed; or why the edit cannot be sent. */
export function continueParams(p: PausedRequest, edit: RequestEdit): { ok: true; params: ContinueParams } | { ok: false; error: string } {
  const original = editOf(p);
  const params: ContinueParams = { requestId: p.id };
  const url = edit.url.trim();
  if (url !== original.url) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      /* reported below */
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return { ok: false, error: t('http, https 로 시작하는 전체 주소여야 합니다.', 'The address must be a full http or https address.') };
    params.url = url;
  }
  const method = edit.method.trim().toUpperCase();
  if (method !== original.method.toUpperCase()) {
    if (!/^[A-Z]+$/.test(method)) return { ok: false, error: t(`쓸 수 없는 메서드입니다: ${edit.method}`, `This method cannot be used: ${edit.method}`) };
    params.method = method;
  }
  if (edit.headers.trim() !== original.headers.trim()) {
    const parsed = parseHeaderLines(edit.headers);
    if (parsed.error) return { ok: false, error: parsed.error };
    params.headers = parsed.headers;
  }
  // A body the browser did not show in full is never replaced by the part that was shown.
  if (p.bodyKnown && edit.body !== original.body) params.postData = toBase64(edit.body);
  return { ok: true, params };
}
