import { PERSONAL_MASK_TAB } from '../native/session-values';
import { clearPersonalMasks, missingPersonalIds, personalMasksByTab, personalMaskVariants, personalTextSecrets, type PersonalField } from '../vault/personal';
import { loadPersonalFields } from '../vault/store';

interface Mask {
  key: string;
  variants?: string[];
}

const versionOf = (field: PersonalField) => field.id + ':' + field.updatedAt;

// This function runs in the extension's ISOLATED world, whose lifetime is the document's.
// Vault fields leave only a version reference. Session-only matching patterns stay here
// so the terminal store can be erased even when the panel is closed. Never read page data.
function documentMasks(add?: Mask): Mask[] {
  const isolated = window as Window & { __bpPersonalMasks?: Map<string, Mask> };
  const masks = isolated.__bpPersonalMasks ??= new Map();
  if (add) masks.set(add.key, add);
  return [...masks.values()];
}

let revision = 0;

export async function rememberPersonalMask(tabId: number, documentId: string, field: PersonalField, sessionOnly: boolean) {
  const key = versionOf(field);
  const variants = personalMaskVariants(field);
  const marker: Mask = sessionOnly ? { key, variants: [...variants] } : { key };
  const [registered] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, world: 'ISOLATED', func: documentMasks, args: [marker],
  });
  if (!registered?.result?.some(m => m.key === key)) throw new Error('Could not protect this document.');
  revision++;
  const masks = personalMasksByTab.get(tabId) ?? new Map();
  masks.set(key, variants);
  personalMasksByTab.set(tabId, masks);
  for (const s of variants) personalTextSecrets.add(s);
  // Notify other panels on every addition. Storage contains no values, field IDs or URLs.
  await chrome.storage.session.set({ [PERSONAL_MASK_TAB + tabId]: crypto.randomUUID() });
}

/** Rebuild the union for all clients from live, previously marked tabs only. An SPA
 * navigation keeps its document registry. A reload or a new document starts empty. */
export async function restorePersonalMasks(): Promise<void> {
  const generation = ++revision;
  const tabs = await chrome.tabs.query({});
  const ids = tabs.flatMap(t => t.id == null ? [] : [t.id]);
  const markers = await chrome.storage.session.get(ids.map(id => PERSONAL_MASK_TAB + id));
  const next = new Map<number, Map<string, Set<string>>>();
  const missing = new Set<string>();
  let vault: ReturnType<typeof loadPersonalFields> | undefined;
  await Promise.all(ids.filter(id => markers[PERSONAL_MASK_TAB + id]).map(async tabId => {
    const [doc] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED', func: documentMasks, args: [],
    }).catch(() => []);
    if (!doc?.result) {
      // A transient injection failure must not expose the previous page.
      const previous = personalMasksByTab.get(tabId);
      if (tabs.some(t => t.id === tabId && /^https?:/.test(t.url ?? ''))) {
        if (previous) next.set(tabId, previous);
        missing.add(String(tabId));
      }
      return;
    }
    const masks = new Map<string, Set<string>>();
    for (const { key, variants } of doc.result) {
      let values = variants ? new Set(variants) : personalMasksByTab.get(tabId)?.get(key);
      if (!values) {
        const field = (await (vault ??= loadPersonalFields()))?.find(f => versionOf(f) === key);
        if (field) values = personalMaskVariants(field);
      }
      if (values) masks.set(key, values);
      else missing.add(key);
    }
    if (masks.size) next.set(tabId, masks);
  }));
  if (generation !== revision) return;
  clearPersonalMasks();
  for (const [id, masks] of next) {
    personalMasksByTab.set(id, masks);
    for (const variants of masks.values()) for (const value of variants) personalTextSecrets.add(value);
  }
  for (const id of missing) missingPersonalIds.add(id);
}
