/** What must hold before autopilot may start: a model that passed the aptitude test, and a site limit. */
import { makeSitePolicy, parseSitePatterns, type SitePolicy } from '../agent/sites';
import { aptitudeKey, type AptitudeStore } from '../aptitude/store';
import { t } from '../i18n';
import type { ProviderConfig } from '../providers/types';
import { firstUrl } from './parse';

/** Why this model may not run autopilot, or undefined when it may. */
export function autopilotBlock(store: AptitudeStore, provider: Pick<ProviderConfig, 'kind' | 'baseUrl' | 'model'> | undefined): string | undefined {
  if (!provider?.model) return t('먼저 설정에서 모델을 연결하세요.', 'Connect a model in Settings first.');
  const record = store[aptitudeKey(provider)];
  if (!record) {
    return t(
      `${provider.model}은(는) 아직 적성 테스트를 하지 않았습니다. 설정 → 모델 연결 → 적성 테스트에서 "오토파일럿 가능"이 나와야 켤 수 있습니다.`,
      `${provider.model} has not taken the aptitude test yet. Autopilot needs "Fit for autopilot" from Settings → Model connection → Aptitude test.`,
    );
  }
  if (record.verdict !== 'autopilot') {
    return t(
      `${provider.model}의 적성 테스트 결과가 "채팅만 권장"이라 오토파일럿을 켤 수 없습니다.`,
      `The aptitude test of ${provider.model} says "Chat only recommended", so autopilot cannot be switched on.`,
    );
  }
  return undefined;
}

export interface AutopilotSites {
  policy: SitePolicy;
  /** The allowed sites, as shown to the user. */
  hosts: string[];
  /** Whether they come from the site limit of the settings. */
  fromSettings: boolean;
  /** Sites named only by the items, beyond the one of the tab: the user has to allow them by hand. */
  extra: string[];
}

type SiteLimit = { enabled?: boolean; allow?: string; block?: string } | undefined;

/** The host[:port] of a web address. Never a pattern: an address with a wildcard in its host names no site. */
export function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    const host = u.host.toLowerCase();
    return (u.protocol === 'http:' || u.protocol === 'https:') && /^[a-z0-9.-]+(:\d+)?$/.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The sites an autopilot run may touch. There is always a limit: the one of the settings when it
 * lists allowed sites, otherwise the site of the tab and the sites named in the items. Blocked
 * sites of the settings stay blocked either way. Undefined: no site can be named, so no run.
 */
export function autopilotSites(siteLimit: SiteLimit, tabUrl: string | undefined, items: readonly string[]): AutopilotSites | undefined {
  const allowed = siteLimit?.enabled ? parseSitePatterns(siteLimit.allow).map((p) => p.text) : [];
  const fromSettings = allowed.length > 0;
  const tabHost = hostOf(tabUrl);
  const hosts = fromSettings ? allowed : [...new Set([tabHost, ...items.map((line) => hostOf(firstUrl(line)))].filter((h): h is string => !!h))];
  const policy = runSitePolicy(hosts, siteLimit);
  return policy ? { policy, hosts, fromSettings, extra: fromSettings ? [] : hosts.filter((h) => h !== tabHost) } : undefined;
}

/**
 * The limit a run works under: the sites confirmed when it started (kept with the run, so going
 * on later from another tab does not widen it) and the blocked sites of the settings as they are now.
 */
export function runSitePolicy(sites: readonly string[], siteLimit: SiteLimit): SitePolicy | undefined {
  if (!sites.length) return undefined;
  return makeSitePolicy(sites.join('\n'), siteLimit?.enabled ? siteLimit.block : undefined);
}
