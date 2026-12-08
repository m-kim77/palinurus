import { loadSettings, saveSettings } from '../settings-store';
import type { ConfirmKind } from './tools';

/** The user's answer to a risky-action question. Only clicks can be allowed beyond 'once'. */
export type ConfirmChoice = 'deny' | 'once' | 'session' | 'site';

export interface AllowDeps {
  loadSites(): Promise<readonly string[]>;
  saveSite(host: string): Promise<void>;
}

export type AskChoice = (what: string, kind: ConfirmKind, host?: string) => Promise<ConfirmChoice>;

/**
 * "Allow this session" for one chat or one MCP client: an answer given in one is not an answer
 * for another, so each gets its own and a new chat starts with a new one.
 */
export interface SessionAllowance {
  clicksAllowed: boolean;
}

export function newSessionAllowance(): SessionAllowance {
  return { clicksAllowed: false };
}

export function canAllowBeyondOnce(kind: ConfirmKind): boolean {
  return kind === 'click';
}

/**
 * An entry that names one site: a bare label like "com" (from an imported or hand-edited
 * backup) would match a whole top-level domain, so only dotted hosts, localhost and IPv6 count.
 */
function isSiteHost(hostname: string): boolean {
  return hostname.includes('.') || hostname === 'localhost' || hostname.startsWith('[');
}

/** Strict parser for an http(s) origin string (scheme + host + optional port, no path/query/hash). */
export function parseSiteOrigin(raw?: string): string {
  const s = (raw ?? '').trim();
  if (!/^https?:\/\/[^/\s?#]+$/i.test(s)) return '';
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    if (!isSiteHost(u.hostname.toLowerCase())) return '';
    return u.origin.toLowerCase();
  } catch {
    return '';
  }
}

export function originOfUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !isSiteHost(u.hostname.toLowerCase())) return undefined;
    return u.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Normalizes a site key to an exact http(s) origin.
 * Accepts full origins / http(s) URLs, and migrates legacy host-only stored values (e.g. "example.com") to "https://example.com".
 */
export function siteKey(site?: string): string {
  const s = (site ?? '').trim();
  if (!s) return '';
  const strict = parseSiteOrigin(s);
  if (strict) return strict;
  if (/^https?:\/\//i.test(s)) return originOfUrl(s) ?? '';
  if (s.includes('://')) return '';
  return parseSiteOrigin(`https://${s}`);
}

export function hostOfUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : undefined;
  } catch {
    return undefined;
  }
}

export function siteAllowed(origin: string | undefined, sites: readonly string[]): boolean {
  const cur = siteKey(origin);
  if (!cur) return false;
  return sites.some((entry) => {
    const allowed = siteKey(entry);
    return !!allowed && cur === allowed;
  });
}

export function withSite(sites: readonly string[], site: string): string[] {
  const key = siteKey(site);
  if (!key) return [...sites];
  const normalized = [...new Set(sites.map((s) => siteKey(s)).filter(Boolean))];
  return normalized.includes(key) ? normalized : [...normalized, key];
}

export function withoutSite(sites: readonly string[], site: string): string[] {
  const key = siteKey(site);
  return sites.filter((s) => s !== site && (!key || siteKey(s) !== key));
}

export const settingsSites: AllowDeps = {
  loadSites: async () => (await loadSettings()).allowedRiskySites ?? [],
  async saveSite(host) {
    const s = await loadSettings();
    await saveSettings({ ...s, allowedRiskySites: withSite(s.allowedRiskySites ?? [], host) });
  },
};

async function siteListOrEmpty(deps: AllowDeps): Promise<readonly string[]> {
  try {
    return await deps.loadSites();
  } catch (e) {
    console.warn('Palinurus: could not read the allowed sites; asking instead.', e);
    return [];
  }
}

async function rememberSite(deps: AllowDeps, host: string): Promise<void> {
  try {
    await deps.saveSite(siteKey(host));
  } catch (e) {
    console.warn(`Palinurus: could not save "always allow" for ${host}; allowing this once.`, e);
  }
}

/** Wraps a question to the user so that "session" and "site" answers are remembered for later clicks. */
export function allowingConfirm(
  ask: AskChoice,
  session: SessionAllowance,
  deps: AllowDeps = settingsSites,
): (what: string, kind: ConfirmKind, host?: string) => Promise<boolean> {
  return async (what, kind, host) => {
    const beyondOnce = canAllowBeyondOnce(kind);
    if (beyondOnce) {
      if (session.clicksAllowed) return true;
      if (siteAllowed(host, await siteListOrEmpty(deps))) return true;
    }
    const choice = await ask(what, kind, host);
    if (choice === 'deny') return false;
    if (beyondOnce && choice === 'session') session.clicksAllowed = true;
    if (beyondOnce && choice === 'site' && siteKey(host)) await rememberSite(deps, host as string);
    return true;
  };
}
