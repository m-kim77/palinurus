import { DEFAULT_PORT } from '../../mcp-bridge/src/protocol';
import { t } from './i18n';
import { USER_MASK_KEY } from './mask/user-rules';
import { trimSlash } from './providers/util';
import { validSettingsFields, type Settings } from './settings-store';
import { clampCap, clampPerSecond } from './recon/limiter';

const nonEmpty = (v: string | undefined): string | undefined => (v?.trim() ? v : undefined);

/** Normalizes a provider baseUrl for comparison: lowercases scheme and host only, keeping path/query case-sensitive. */
function normalizeProviderTargetUrl(raw: string): string {
  const trimmed = trimSlash(raw.trim());
  try {
    const u = new URL(trimmed);
    const rest = trimSlash(`${u.pathname}${u.search}${u.hash}`);
    return `${u.origin.toLowerCase()}${rest}`;
  } catch {
    return trimmed;
  }
}

export interface BackupSecurityChange {
  kind: 'autonomy' | 'allowRules' | 'confirmRisky' | 'alwaysAskPay' | 'alwaysAllowEval' | 'siteLimit' | 'devTools' | 'reconTools' | 'bridge' | 'provider' | 'activeProviderId' | 'readerModel' | 'delegateModels' | 'rawRequestSites' | 'resendLimits';
  summary: string;
}

export interface BackupImportReview {
  merged: Settings;
  safeMerged: Settings;
  securityChanges: BackupSecurityChange[];
  importedProviders: number;
  safeImportedProviders: number;
}

/**
 * Prepares settings for JSON export, without CLI accounts and the start choice.
 * When `includeSecrets` is false (default), strips providers[].apiKey, bridge.token and web.braveKey.
 */
export function prepareBackupSettings(full: Settings, includeSecrets: boolean): Settings {
  // CLI accounts hold absolute paths of this computer, so they and the start choice that names them stay out of every backup.
  const { accounts: _accounts, startWith: _startWith, ...settings } = full;
  // The user's "hide from the AI" values never leave the device, not even with secrets included.
  delete (settings as Record<string, unknown>)[USER_MASK_KEY];
  if (includeSecrets) return structuredClone(settings);
  const providers = settings.providers.map(({ apiKey: _k, ...rest }) => rest);
  const bridge = settings.bridge ? (({ token: _t, ...rest }) => rest)(settings.bridge) : undefined;
  const web = settings.web ? (({ braveKey: _b, ...rest }) => rest)(settings.web) : undefined;
  return {
    ...settings,
    providers,
    ...(bridge ? { bridge } : {}),
    ...(web ? { web } : {}),
  };
}

function normalizeSiteLimit(s: Settings['siteLimit']) {
  return {
    enabled: !!s?.enabled,
    allow: (s?.allow ?? '').trim(),
    block: (s?.block ?? '').trim(),
  };
}

function normalizeBridge(b: Settings['bridge']) {
  return {
    enabled: !!b?.enabled,
    port: b?.port ?? DEFAULT_PORT,
    token: b?.token ?? '',
  };
}

/**
 * Merges imported settings into current settings, computes any security-relevant differences,
 * and also builds a `safeMerged` version that imports non-security settings while preserving
 * current security-relevant fields if the user declines them.
 */
export function mergeImportedSettingsWithReview(current: Settings, rawIncoming: unknown): BackupImportReview {
  // Accounts and the start choice are never imported: the current ones stay.
  const { accounts: _accounts, startWith: _startWith, ...incoming } = validSettingsFields(rawIncoming);
  // Personal access belongs to the local workspaces. An imported backup cannot grant it.
  if (incoming.terminal) {
    incoming.terminal.personalWorkspaces = current.terminal?.personalWorkspaces;
    incoming.terminal.allowInternet = current.terminal?.allowInternet;
  }
  const providers = [...current.providers];
  const safeProviders = [...current.providers];
  const securityChanges: BackupSecurityChange[] = [];
  let safeImportedProviders = 0;

  for (const p of incoming.providers) {
    const incomingKey = nonEmpty(p.apiKey);
    const cleaned = incomingKey ? { ...p, apiKey: incomingKey } : (({ apiKey: _k, ...rest }) => rest)(p);
    const i = providers.findIndex((x) => x.id === p.id);
    if (i >= 0) {
      const prev = providers[i];
      const sameTarget = prev.kind === p.kind && normalizeProviderTargetUrl(prev.baseUrl) === normalizeProviderTargetUrl(p.baseUrl);
      const nextEntry = { ...cleaned, ...(!incomingKey && sameTarget && prev.apiKey ? { apiKey: prev.apiKey } : {}) };
      providers[i] = nextEntry;
      if (sameTarget) {
        safeProviders[i] = nextEntry;
        safeImportedProviders += 1;
      } else {
        securityChanges.push({
          kind: 'provider',
          summary: t(
            `모델 연결 "${p.name}" 주소 변경: ${prev.baseUrl} → ${p.baseUrl}`,
            `Provider "${p.name}" endpoint changed: ${prev.baseUrl} → ${p.baseUrl}`,
          ),
        });
      }
    } else {
      providers.push(cleaned);
      securityChanges.push({
        kind: 'provider',
        summary: t(
          `새 모델 연결 추가: "${p.name}" (${p.kind}, ${p.baseUrl})`,
          `New model provider: "${p.name}" (${p.kind}, ${p.baseUrl})`,
        ),
      });
    }
  }

  let mergedBridge = incoming.bridge
    ? {
        ...current.bridge,
        ...incoming.bridge,
        ...(nonEmpty(incoming.bridge.token)
          ? { token: incoming.bridge.token }
          : current.bridge?.token
            ? { token: current.bridge.token }
            : {}),
      }
    : current.bridge;
  // Never leave MCP half-enabled without a token on a fresh profile.
  if (mergedBridge?.enabled && !nonEmpty(mergedBridge.token)) {
    mergedBridge = { ...mergedBridge, enabled: false };
  }

  let mergedWeb = incoming.web
    ? {
        ...current.web,
        ...incoming.web,
        ...(nonEmpty(incoming.web.braveKey)
          ? { braveKey: incoming.web.braveKey }
          : current.web?.braveKey
            ? { braveKey: current.web.braveKey }
            : {}),
      }
    : current.web;
  if (mergedWeb && !nonEmpty(mergedWeb.braveKey)) {
    const { braveKey: _b, ...rest } = mergedWeb;
    mergedWeb = rest;
  }

  const nextActiveId = providers.some((p) => p.id === incoming.activeProviderId)
    ? incoming.activeProviderId
    : current.activeProviderId ?? providers[0]?.id;

  const merged: Settings = {
    ...current,
    ...incoming,
    providers,
    ...(mergedBridge ? { bridge: mergedBridge } : {}),
    ...(mergedWeb ? { web: mergedWeb } : {}),
    activeProviderId: nextActiveId,
  };

  const curConfirmRisky = current.confirmRisky !== false;
  const nextConfirmRisky = merged.confirmRisky !== false;
  if (curConfirmRisky !== nextConfirmRisky) {
    securityChanges.push({
      kind: 'confirmRisky',
      summary: t(
        `위험한 동작 확인: ${curConfirmRisky ? '켜짐' : '꺼짐'} → ${nextConfirmRisky ? '켜짐' : '꺼짐'}`,
        `Confirm risky actions: ${curConfirmRisky ? 'on' : 'off'} → ${nextConfirmRisky ? 'on' : 'off'}`,
      ),
    });
  }

  const curEval = current.alwaysAllowEval === true;
  const nextEval = merged.alwaysAllowEval === true;
  if (curEval !== nextEval) {
    securityChanges.push({
      kind: 'alwaysAllowEval',
      summary: t(
        `JavaScript 실행 항상 허용: ${curEval ? '켜짐' : '꺼짐'} → ${nextEval ? '켜짐' : '꺼짐'}`,
        `Always allow running JavaScript: ${curEval ? 'on' : 'off'} → ${nextEval ? 'on' : 'off'}`,
      ),
    });
  }

  const curAskPay = current.alwaysAskPay !== false;
  const nextAskPay = merged.alwaysAskPay !== false;
  if (curAskPay !== nextAskPay) {
    securityChanges.push({
      kind: 'alwaysAskPay',
      summary: t(
        `결제·구매는 항상 묻기: ${curAskPay ? '켜짐' : '꺼짐'} → ${nextAskPay ? '켜짐' : '꺼짐'}`,
        `Always ask before paying or buying: ${curAskPay ? 'on' : 'off'} → ${nextAskPay ? 'on' : 'off'}`,
      ),
    });
  }

  const curSite = normalizeSiteLimit(current.siteLimit);
  const nextSite = normalizeSiteLimit(merged.siteLimit);
  if (curSite.enabled !== nextSite.enabled || curSite.allow !== nextSite.allow || curSite.block !== nextSite.block) {
    securityChanges.push({
      kind: 'siteLimit',
      summary: t(
        `사이트 제한 설정 변경 (${curSite.enabled ? '켜짐' : '꺼짐'} → ${nextSite.enabled ? '켜짐' : '꺼짐'})`,
        `Site limit changed (${curSite.enabled ? 'on' : 'off'} → ${nextSite.enabled ? 'on' : 'off'})`,
      ),
    });
  }

  const curDev = !!current.toolGroups?.dev;
  const nextDev = !!merged.toolGroups?.dev;
  if (curDev !== nextDev) {
    securityChanges.push({
      kind: 'devTools',
      summary: t(
        `Dev 도구(evaluate_js): ${curDev ? '켜짐' : '꺼짐'} → ${nextDev ? '켜짐' : '꺼짐'}`,
        `Dev tools (evaluate_js): ${curDev ? 'on' : 'off'} → ${nextDev ? 'on' : 'off'}`,
      ),
    });
  }

  // Recon tools send requests with the user's login: switching them on from a file is reviewed like evaluate_js.
  const curRecon = !!current.toolGroups?.recon;
  const nextRecon = !!merged.toolGroups?.recon;
  if (curRecon !== nextRecon) {
    securityChanges.push({
      kind: 'reconTools',
      summary: t(
        `Recon 도구(resend_request 등): ${curRecon ? '켜짐' : '꺼짐'} → ${nextRecon ? '켜짐' : '꺼짐'}`,
        `Recon tools (resend_request and others): ${curRecon ? 'on' : 'off'} → ${nextRecon ? 'on' : 'off'}`,
      ),
    });
  }

  const curBridge = normalizeBridge(current.bridge);
  const nextBridge = normalizeBridge(merged.bridge);
  if (curBridge.enabled !== nextBridge.enabled || curBridge.port !== nextBridge.port || curBridge.token !== nextBridge.token) {
    securityChanges.push({
      kind: 'bridge',
      summary: t(
        `MCP 브리지 설정 변경 (${curBridge.enabled ? '켜짐' : '꺼짐'}:${curBridge.port} → ${nextBridge.enabled ? '켜짐' : '꺼짐'}:${nextBridge.port})`,
        `MCP bridge changed (${curBridge.enabled ? 'on' : 'off'}:${curBridge.port} → ${nextBridge.enabled ? 'on' : 'off'}:${nextBridge.port})`,
      ),
    });
  }

  if (current.activeProviderId !== merged.activeProviderId) {
    const curName = current.providers.find((p) => p.id === current.activeProviderId)?.name ?? current.activeProviderId ?? '(none)';
    const nextName = merged.providers.find((p) => p.id === merged.activeProviderId)?.name ?? merged.activeProviderId ?? '(none)';
    securityChanges.push({
      kind: 'activeProviderId',
      summary: t(
        `기본 모델 연결 변경: ${curName} → ${nextName}`,
        `Active model provider changed: ${curName} → ${nextName}`,
      ),
    });
  }

  // The reader gets the page text: which connection reads it is reviewed like the chat's own.
  if ((current.readerModel ?? 'same') !== (merged.readerModel ?? 'same')) {
    const name = (id?: string) => (!id || id === 'same' ? t('채팅과 같음', 'same as the chat') : (merged.providers.find((p) => p.id === id)?.name ?? id));
    securityChanges.push({
      kind: 'readerModel',
      summary: t(`페이지 읽기(ask_page) 모델 변경: ${name(current.readerModel)} → ${name(merged.readerModel)}`, `Page reader (ask_page) model changed: ${name(current.readerModel)} → ${name(merged.readerModel)}`),
    });
  }

  // Which model connections an MCP client may hand work to: only the user widens it.
  const ids = (v?: string[]) => [...new Set(v ?? [])];
  const before = ids(current.delegateModels);
  const after = ids(merged.delegateModels);
  const addedModels = after.filter((x) => !before.includes(x));
  const removedModels = before.filter((x) => !after.includes(x));
  if (addedModels.length || removedModels.length) {
    const label = (id: string) => merged.providers.find((p) => p.id === id)?.name ?? current.providers.find((p) => p.id === id)?.name ?? id;
    const list = (xs: string[]) => xs.map(label).join(', ');
    securityChanges.push({
      kind: 'delegateModels',
      summary: t(
        `위임 가능 모델 변경${addedModels.length ? ` (추가: ${list(addedModels)})` : ''}${removedModels.length ? ` (제거: ${list(removedModels)})` : ''}`,
        `Models an MCP client may delegate to changed${addedModels.length ? ` (added: ${list(addedModels)})` : ''}${removedModels.length ? ` (removed: ${list(removedModels)})` : ''}`,
      ),
    });
  }

  securityChanges.push(...rawSitesChange(current, merged), ...resendLimitsChange(current, merged));

  const safeToolGroups =
    merged.toolGroups || current.toolGroups
      ? {
          ...(merged.toolGroups ?? current.toolGroups),
          dev: current.toolGroups?.dev ?? false,
          recon: current.toolGroups?.recon ?? false,
        }
      : undefined;

  const safeMerged: Settings = {
    ...merged,
    providers: safeProviders,
    activeProviderId: current.activeProviderId,
    readerModel: current.readerModel,
    delegateModels: current.delegateModels,
    confirmRisky: current.confirmRisky,
    alwaysAskPay: current.alwaysAskPay,
    alwaysAllowEval: current.alwaysAllowEval,
    siteLimit: current.siteLimit,
    bridge: current.bridge,
    rawRequestSites: current.rawRequestSites,
    resendCap: current.resendCap,
    resendPerSecond: current.resendPerSecond,
    ...(safeToolGroups ? { toolGroups: safeToolGroups } : {}),
  };

  return {
    merged,
    safeMerged,
    securityChanges,
    importedProviders: incoming.providers.length,
    safeImportedProviders,
  };
}

const siteLines = (v?: string): string[] => [...new Set((v ?? '').split(/[\n,]+/).map((l) => l.trim().toLowerCase()).filter(Boolean))];

/** The sites shown unmasked to the AI: only the user changes them, so a file that would is reviewed. */
function rawSitesChange(current: Settings, merged: Settings): BackupSecurityChange[] {
  const before = siteLines(current.rawRequestSites);
  const after = siteLines(merged.rawRequestSites);
  const added = after.filter((x) => !before.includes(x));
  const removed = before.filter((x) => !after.includes(x));
  if (!added.length && !removed.length) return [];
  const words = (ko: string, en: string, list: string[]) => (list.length ? t(`${ko} ${list.join(', ')}`, `${en} ${list.join(', ')}`) : '');
  const detail = [words('추가:', 'added:', added), words('제거:', 'removed:', removed)].filter(Boolean).join('; ');
  return [{ kind: 'rawRequestSites', summary: t(`가리지 않고 보여 줄 사이트 변경 (${detail})`, `Sites shown unmasked to the AI changed (${detail})`) }];
}

/** How fast and how often resend_request may send with the user's login. */
function resendLimitsChange(current: Settings, merged: Settings): BackupSecurityChange[] {
  const cap = [clampCap(current.resendCap), clampCap(merged.resendCap)];
  const rate = [clampPerSecond(current.resendPerSecond), clampPerSecond(merged.resendPerSecond)];
  if (cap[0] === cap[1] && rate[0] === rate[1]) return [];
  return [
    {
      kind: 'resendLimits',
      summary: t(`다시 보내기 한도 변경 (대화당 ${cap[0]} → ${cap[1]}회, 초당 ${rate[0]} → ${rate[1]}회)`, `Resend limits changed (${cap[0]} → ${cap[1]} per conversation, ${rate[0]} → ${rate[1]} per second)`),
    },
  ];
}

/**
 * Merges imported settings into current settings while keeping existing secrets
 * whenever a backup omitted them (exported without "Include API keys & secrets").
 */
export function mergeImportedSettings(current: Settings, rawIncoming: unknown): { merged: Settings; importedProviders: number } {
  const { merged, importedProviders } = mergeImportedSettingsWithReview(current, rawIncoming);
  return { merged, importedProviders };
}
