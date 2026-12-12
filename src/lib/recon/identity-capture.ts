/**
 * "Save this tab's login as identity B": the site's cookies (from the browser, over the debugger,
 * HttpOnly ones included) and the Authorization header of its newest recorded credentialed request.
 */
import { debuggerManager } from '../browser/debugger';
import { networkLog } from '../browser/network';
import { t } from '../i18n';
import { latestAuthorization, type Identity, type IdentityCookie } from './identity';
import { saveIdentity } from './identity-store';
import { registrableSite } from './target';

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
}

async function allCookies(tabId: number): Promise<CdpCookie[]> {
  const viaStorage = await debuggerManager.send<{ cookies: CdpCookie[] }>(tabId, 'Storage.getCookies').catch(() => undefined);
  if (viaStorage?.cookies) return viaStorage.cookies;
  return (await debuggerManager.send<{ cookies: CdpCookie[] }>(tabId, 'Network.getAllCookies')).cookies ?? [];
}

const siteOfDomain = (domain: string) => registrableSite(domain.replace(/^\./, '').toLowerCase());

/** Saves the tab's login under `name`; returns the error to show, or undefined when saved. */
export async function captureIdentity(tabId: number, tabUrl: string, name: string): Promise<string | undefined> {
  let host: string;
  try {
    const u = new URL(tabUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not a web page');
    host = u.hostname;
  } catch {
    return t('웹 페이지 탭에서만 저장할 수 있습니다.', 'Only a web page tab can be saved.');
  }
  const site = registrableSite(host);
  try {
    const cookies: IdentityCookie[] = (await allCookies(tabId))
      .filter((c) => siteOfDomain(c.domain) === site)
      .map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: !!c.secure }));
    const authorization = latestAuthorization(networkLog.entries.filter((e) => e.tabId === tabId), site);
    if (!cookies.length && !authorization) return t(`${site}의 쿠키도 Authorization 헤더도 없습니다. 그 계정으로 로그인한 뒤 페이지를 다시 불러오고 저장하세요.`, `No cookies and no Authorization header for ${site}. Log in as that account, reload the page, then save.`);
    const identity: Identity = { name: name.trim(), site, cookies, ...(authorization ? { authorization } : {}), ...(tabUrl.startsWith('https:') ? { secureOnly: true } : {}), capturedAt: Date.now() };
    return await saveIdentity(identity);
  } catch (e) {
    return t(`저장하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, `Could not save: ${e instanceof Error ? e.message : String(e)}`);
  }
}
