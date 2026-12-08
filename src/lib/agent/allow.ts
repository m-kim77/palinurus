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

export function siteKey(host?: string): string {
  return (host ?? '').trim().toLowerCase().replace(/^www\./, '');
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

/**
 * An entry that names one site: a bare label like "com" (from an imported or hand-edited
 * backup) would match a whole top-level domain, so only dotted hosts, localhost and IPv6 count.
 */
function isSiteEntry(key: string): boolean {
  return key.includes('.') || /^localhost(:\d+)?$/.test(key) || key.startsWith('[');
}

export function siteAllowed(host: string | undefined, sites: readonly string[]): boolean {
  const h = siteKey(host);
  if (!h) return false;
  return sites.some((entry) => {
    const s = siteKey(entry);
    return isSiteEntry(s) && (h === s || h.endsWith(`.${s}`));
  });
}

export function withSite(sites: readonly string[], host: string): string[] {
  const key = siteKey(host);
  return !key || sites.includes(key) ? [...sites] : [...sites, key];
}

export function withoutSite(sites: readonly string[], host: string): string[] {
  const key = siteKey(host);
  return sites.filter((s) => s !== key);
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
