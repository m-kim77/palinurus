/**
 * Before reading with a local server: the model it has loaded (a local server answers with that one),
 * and for LM Studio the context length that model is loaded with. Best effort: nothing found, nothing changed.
 */
import { servedModel } from '../providers/served';
import type { ProviderConfig } from '../providers/types';
import { isLocalUrl, trimSlash } from '../providers/util';
import { parseLMStudioContext } from './context';

const PROBE_TIMEOUT_MS = 3000;

export interface ReaderProbe {
  /** The model the server has loaded, when it is not the saved one. */
  model?: string;
  /** Context tokens the server reports for the model. */
  contextTokens?: number;
}

async function lmStudioContext(cfg: ProviderConfig, model: string): Promise<number | undefined> {
  const root = trimSlash(cfg.baseUrl).replace(/\/v1$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${root}/api/v0/models`, { signal: ctrl.signal, headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {} });
    return res.ok ? parseLMStudioContext(await res.json(), model) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeReader(cfg: ProviderConfig): Promise<ReaderProbe> {
  if (cfg.kind !== 'openai' || !isLocalUrl(cfg.baseUrl)) return {};
  const model = (await servedModel(cfg).catch(() => null)) ?? undefined;
  const contextTokens = cfg.numCtx ? undefined : await lmStudioContext(cfg, model ?? cfg.model);
  return { ...(model ? { model } : {}), ...(contextTokens ? { contextTokens } : {}) };
}
