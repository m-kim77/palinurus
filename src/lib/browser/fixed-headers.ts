/**
 * Fixed headers: request headers added to every request to one site while switched on
 * (a debug flag, a test tenant, a token for a staging API). Done with a declarativeNetRequest
 * session rule, so it also applies to tabs the debugger is not attached to.
 */
import { t } from '../i18n';

export const FIXED_HEADERS_KEY = 'fixedHeaders';
/** Rule 1 is the background's own Origin rule. */
export const FIXED_HEADERS_RULE_ID = 2;

export interface FixedHeader {
  name: string;
  value: string;
}

export interface FixedHeaders {
  enabled: boolean;
  /** The one host the headers go to (subdomains included), optionally with a port. Required. */
  scope: string;
  headers: FixedHeader[];
}

export const NO_FIXED_HEADERS: FixedHeaders = { enabled: false, scope: '', headers: [] };

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Headers the browser owns; changing them breaks the request rather than helping a test. */
const REFUSED_NAMES = ['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade'];

/** The host (and port) a scope names, or null when it names none or is too wide. */
export function scopeHost(scope: string): string | null {
  const text = scope.trim().toLowerCase();
  if (!text || /\s/.test(text)) return null;
  const withoutScheme = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const pasted = withoutScheme !== text;
  // A pasted address keeps only its host; a typed scope must be a host and nothing else.
  const hostPort = pasted ? withoutScheme.split(/[/?#]/)[0] : withoutScheme;
  const [, rawHost, port] = /^(.*?)(?::(\d{1,5}))?$/.exec(hostPort) ?? [];
  const host = rawHost?.replace(/^\*\./, '') ?? '';
  if (!HOST_RE.test(host)) return null;
  // One label would be a whole top-level domain ("com"); only localhost is a real single-label host.
  if (!host.includes('.') && host !== 'localhost') return null;
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
  return port ? `${host}:${port}` : host;
}

/** The declarativeNetRequest urlFilter for a scope: anchored to the host, ending at a separator. */
export function scopeFilter(scope: string): string | null {
  const host = scopeHost(scope);
  return host ? `||${host}^` : null;
}

/** The scope as it is applied, for display ("api.shop.test"). */
export function scopeLabel(scope: string): string {
  return scopeHost(scope) ?? scope.trim();
}

/** What stops these headers from being applied, in words for the user; null when they are fine. */
export function checkFixedHeaders(cfg: FixedHeaders): string | null {
  if (!cfg.scope.trim()) return t('적용 범위(사이트)를 적어야 합니다. 예: api.example.com', 'A scope (site) is required, e.g. api.example.com');
  if (!scopeFilter(cfg.scope)) return t('적용 범위는 사이트 하나여야 합니다. 예: api.example.com 또는 localhost:3000', 'The scope must be one site, e.g. api.example.com or localhost:3000');
  if (!cfg.headers.length) return t('헤더를 하나 이상 적으세요.', 'Add at least one header.');
  for (const h of cfg.headers) {
    const bad = !HEADER_NAME_RE.test(h.name) || REFUSED_NAMES.includes(h.name.toLowerCase()) || /[\r\n\0]/.test(h.value) || !h.value;
    if (bad) return t(`쓸 수 없는 헤더입니다: ${h.name || '(이름 없음)'}`, `This header cannot be used: ${h.name || '(no name)'}`);
  }
  return null;
}

export interface FixedHeaderRule {
  id: number;
  priority: number;
  action: { type: 'modifyHeaders'; requestHeaders: { header: string; operation: 'set'; value: string }[] };
  condition: { urlFilter: string; resourceTypes: string[]; excludedInitiatorDomains: string[] };
}

/** The rule for these headers, or null when they are off or not valid. The extension's own requests (model calls) are left alone. */
export function buildFixedHeaderRule(cfg: FixedHeaders, extensionId: string, resourceTypes: string[]): FixedHeaderRule | null {
  const urlFilter = scopeFilter(cfg.scope);
  if (!cfg.enabled || !urlFilter || checkFixedHeaders(cfg)) return null;
  return {
    id: FIXED_HEADERS_RULE_ID,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: cfg.headers.map((h) => ({ header: h.name, operation: 'set', value: h.value })) },
    condition: { urlFilter, resourceTypes, excludedInitiatorDomains: [extensionId] },
  };
}

export function normalizeFixedHeaders(raw: unknown): FixedHeaders {
  if (!raw || typeof raw !== 'object') return NO_FIXED_HEADERS;
  const v = raw as Record<string, unknown>;
  const headers = Array.isArray(v.headers)
    ? v.headers.flatMap((h: unknown) => {
        const x = h as Record<string, unknown> | null;
        return x && typeof x.name === 'string' && typeof x.value === 'string' ? [{ name: x.name, value: x.value }] : [];
      })
    : [];
  return { enabled: v.enabled === true, scope: typeof v.scope === 'string' ? v.scope.trim() : '', headers };
}

export async function loadFixedHeaders(): Promise<FixedHeaders> {
  const r = await chrome.storage.local.get(FIXED_HEADERS_KEY);
  return normalizeFixedHeaders(r[FIXED_HEADERS_KEY]);
}

/** Replaces the session rule with what `cfg` asks for (no rule when off or not valid). */
export async function applyFixedHeaders(cfg: FixedHeaders): Promise<void> {
  const rule = buildFixedHeaderRule(cfg, chrome.runtime.id, Object.values(chrome.declarativeNetRequest.ResourceType));
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [FIXED_HEADERS_RULE_ID],
    addRules: rule ? [rule as unknown as chrome.declarativeNetRequest.Rule] : [],
  });
}

/** Stores the headers and applies them at once. Kept apart from the settings so a settings backup never carries a token. */
export async function saveFixedHeaders(cfg: FixedHeaders): Promise<void> {
  const before = await loadFixedHeaders();
  await applyFixedHeaders(cfg);
  try {
    await chrome.storage.local.set({ [FIXED_HEADERS_KEY]: cfg });
  } catch (e) {
    // Not stored: the rule goes back to what storage says, so headers are never on unseen.
    await applyFixedHeaders(before);
    throw e;
  }
}
