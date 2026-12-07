import { trimSlash } from './providers/util';
import { validSettingsFields, type Settings } from './settings-store';

const nonEmpty = (v: string | undefined): string | undefined => (v?.trim() ? v : undefined);

/**
 * Prepares settings for JSON export.
 * When `includeSecrets` is false (default), strips providers[].apiKey, bridge.token and web.braveKey.
 */
export function prepareBackupSettings(settings: Settings, includeSecrets: boolean): Settings {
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

/**
 * Merges imported settings into current settings while keeping existing secrets
 * whenever a backup omitted them (exported without "Include API keys & secrets").
 */
export function mergeImportedSettings(current: Settings, rawIncoming: unknown): { merged: Settings; importedProviders: number } {
  const incoming = validSettingsFields(rawIncoming);
  const providers = [...current.providers];
  for (const p of incoming.providers) {
    const incomingKey = nonEmpty(p.apiKey);
    const cleaned = incomingKey ? { ...p, apiKey: incomingKey } : (({ apiKey: _k, ...rest }) => rest)(p);
    const i = providers.findIndex((x) => x.id === p.id);
    if (i >= 0) {
      const prev = providers[i];
      const sameTarget = prev.kind === p.kind && trimSlash(prev.baseUrl).toLowerCase() === trimSlash(p.baseUrl).toLowerCase();
      providers[i] = { ...cleaned, ...(!incomingKey && sameTarget && prev.apiKey ? { apiKey: prev.apiKey } : {}) };
    } else {
      providers.push(cleaned);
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

  const merged: Settings = {
    ...current,
    ...incoming,
    providers,
    ...(mergedBridge ? { bridge: mergedBridge } : {}),
    ...(mergedWeb ? { web: mergedWeb } : {}),
    activeProviderId: providers.some((p) => p.id === incoming.activeProviderId)
      ? incoming.activeProviderId
      : current.activeProviderId ?? providers[0]?.id,
  };
  return { merged, importedProviders: incoming.providers.length };
}
