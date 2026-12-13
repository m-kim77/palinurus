// Local servers (Unsloth Studio, LM Studio, Ollama) serve whatever the user loaded in their own
// app, which is often not the model saved in the connection. Before a run the connection is
// pointed at the loaded model, and the change is saved so the panel shows what really answers.
import { loadSettings, saveSettings } from '../settings-store';
import { createClient, knownKey } from './index';
import type { ModelStatus, ProviderConfig } from './types';
import { isLocalUrl, trimSlash, VISION_HINT } from './util';
import { t } from '../i18n';

/** "Unsloth Studio: X is loaded on the server, so it is used instead of Y." */
export function servedNote(name: string, from: string, to: string): string {
  return from
    ? t(`${name}: 서버에 올라간 모델 ${to}을(를) 사용합니다 (설정에 있던 ${from} 대신).`, `${name}: using ${to}, the model loaded on the server (instead of ${from}).`)
    : t(`${name}: 서버에 올라간 모델 ${to}을(를) 사용합니다.`, `${name}: using ${to}, the model loaded on the server.`);
}

/** "qwen3" and "qwen3:latest" are one Ollama model; "X" and "X:Q4_K_M" one Unsloth GGUF. */
export function sameModel(a: string, b: string): boolean {
  const norm = (m: string) => m.trim().toLowerCase().replace(/:latest$/, '');
  const x = norm(a);
  const y = norm(b);
  return x === y || (!y.includes(':') && x.startsWith(`${y}:`)) || (!x.includes(':') && y.startsWith(`${x}:`));
}

/** The model to use instead of cfg.model, or null to keep it. */
export function pickServed(cfg: Pick<ProviderConfig, 'kind' | 'model'>, status: ModelStatus): string | null {
  // Ollama lists embedding and reranking models alongside chat models in both tags and ps.
  const canChat = (name: string) => cfg.kind !== 'ollama' || !/embed|rerank|\bbge(?:m3)?\b|\be5\b|minilm|all-mpnet/i.test(name.replaceAll('_', '-'));
  const models = status.models.filter(canChat);
  const loaded = status.loaded?.filter(canChat);
  const want = cfg.model.trim();
  if (!want) return loaded?.[0] ?? models[0] ?? null;
  if (loaded?.length) return loaded.some((m) => sameModel(want, m)) ? null : loaded[0];
  // Nothing reported as loaded. A model the server does not have at all can't answer:
  // llama.cpp and vLLM serve only what they list, and Ollama loads any installed model on demand.
  // Unsloth Studio and LM Studio with nothing loaded keep the saved model (the chat says to load one).
  if (models.length && !models.some((m) => sameModel(want, m)) && (loaded == null || cfg.kind === 'ollama')) return models[0];
  return null;
}

export function followsLoaded(cfg: ProviderConfig): boolean {
  return cfg.followLoaded !== false && cfg.kind !== 'anthropic' && isLocalUrl(cfg.baseUrl);
}

/** A run asks right before it starts; translation asks per batch, so answers are kept briefly. */
const recent = new Map<string, { at: number; status: Promise<ModelStatus | null> }>();
const KEEP_MS = 4000;

export function clearServedCache() {
  recent.clear();
}

async function statusOf(cfg: ProviderConfig): Promise<ModelStatus | null> {
  const key = `${cfg.kind}|${trimSlash(cfg.baseUrl)}|${cfg.apiKey ?? ''}`;
  const hit = recent.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.status;
  const client = createClient(cfg);
  // A server that is down or refuses the key is left to the run itself to report.
  const status = client.modelStatus ? client.modelStatus().catch(() => null) : Promise.resolve(null);
  recent.set(key, { at: Date.now(), status });
  return status;
}

/** The loaded model to switch to, or null to keep the saved one. */
export async function servedModel(cfg: ProviderConfig): Promise<string | null> {
  if (!followsLoaded(cfg)) return null;
  const status = await statusOf(cfg);
  if (!status) return null;
  const to = pickServed(cfg, status);
  return to && to !== cfg.model ? to : null;
}

export interface ModelSwitch {
  provider: ProviderConfig;
  from: string;
  to: string;
}

function switched(p: ProviderConfig, to: string): ProviderConfig {
  // A vision flag that came from the old model's name follows the new name; one the user set by hand stays.
  const vision = VISION_HINT.test(to) || (!!p.vision && !VISION_HINT.test(p.model));
  return { ...p, model: to, vision };
}

/**
 * A local connection saved without a key borrows the one another connection uses for the same
 * server (Unsloth Studio wants a key even on localhost; a second connection often lacks it).
 */
function withKnownKey(p: ProviderConfig, all: ProviderConfig[]): ProviderConfig {
  if (p.apiKey || !followsLoaded(p)) return p;
  const apiKey = knownKey(all, p.baseUrl);
  return apiKey ? { ...p, apiKey } : p;
}

/** Saves the switches (and borrowed keys) into the stored settings, where the model is still the one checked. */
async function persist(updates: { id: string; from: string; to?: string; apiKey?: string }[]) {
  if (!updates.length) return;
  const s = await loadSettings();
  let dirty = false;
  const providers = s.providers.map((p) => {
    const u = updates.find((x) => x.id === p.id && p.model === x.from);
    if (!u) return p;
    let next = p;
    if (u.apiKey && !p.apiKey) next = { ...next, apiKey: u.apiKey };
    if (u.to) next = switched(next, u.to);
    if (next !== p) dirty = true;
    return next;
  });
  if (dirty) await saveSettings({ ...s, providers });
}

export interface Served {
  /** The connection to run with: the loaded model, and a key borrowed from a sibling connection. */
  provider: ProviderConfig;
  /** Set when the model changed (worth telling the user). */
  switched?: { from: string; to: string };
}

/** Points cfg at the server's loaded model when it differs, and saves that. */
export async function syncServedModel(cfg: ProviderConfig): Promise<Served> {
  const keyed = cfg.apiKey || !followsLoaded(cfg) ? cfg : withKnownKey(cfg, (await loadSettings().catch(() => null))?.providers ?? []);
  const to = await servedModel(keyed);
  const borrowed = keyed.apiKey !== cfg.apiKey ? keyed.apiKey : undefined;
  if (to || borrowed) await persist([{ id: cfg.id, from: cfg.model, to: to ?? undefined, apiKey: borrowed }]).catch(() => {});
  return to ? { provider: switched(keyed, to), switched: { from: cfg.model, to } } : { provider: keyed };
}

/** Checks every local connection at once (the panel opening, coming back to it). */
export async function syncAllServed(): Promise<ModelSwitch[]> {
  const s = await loadSettings();
  const found = await Promise.all(
    s.providers.map(async (p) => {
      const keyed = withKnownKey(p, s.providers);
      const to = await servedModel(keyed);
      return { p, keyed, to };
    }),
  );
  await persist(
    found
      .filter((f) => f.to || f.keyed.apiKey !== f.p.apiKey)
      .map((f) => ({ id: f.p.id, from: f.p.model, to: f.to ?? undefined, apiKey: f.keyed.apiKey !== f.p.apiKey ? f.keyed.apiKey : undefined })),
  ).catch(() => {});
  return found.flatMap((f) => (f.to ? [{ provider: switched(f.keyed, f.to), from: f.p.model, to: f.to }] : []));
}
