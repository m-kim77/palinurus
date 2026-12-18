import { ensureTrustedSessionAccess, listSessionValues, PERSONAL_MASK_REFS_KEY, PERSONAL_MASK_TAB } from '../native/session-values';
import { clearDocumentMasks, releasePersonalSessionMasks, missingOnTab, missingPersonalIds, personalMasksByTab, personalMaskVariants, personalTextSecrets, retainPersonalSessionMasks, type PersonalField } from '../vault/personal';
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

/**
 * What a reopened side panel needs to keep masking after the page it was filled on is gone.
 * Per owning terminal session: the vault version keys (id:updatedAt) and the ids of
 * "this session only" values, which still sit in the session-values store. References only,
 * never a value. It is wiped with the session values (clearSessionValues) and when the
 * session's masks are released. Only terminal sessions are persisted: an external MCP client's
 * link dies with the panel, so its masks may end with it.
 */
interface MaskRefs { vault: string[]; session: string[] }
type MaskRecord = Record<string, MaskRefs>;

async function readRecord(): Promise<MaskRecord> {
  const raw = (await chrome.storage.session.get(PERSONAL_MASK_REFS_KEY))[PERSONAL_MASK_REFS_KEY];
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as MaskRecord : {};
}

async function recordMaskRef(owner: string, field: PersonalField, sessionOnly: boolean) {
  await ensureTrustedSessionAccess();
  const record = await readRecord();
  const refs = record[owner] ?? { vault: [], session: [] };
  const kind = sessionOnly ? 'session' : 'vault';
  const ref = sessionOnly ? field.id : versionOf(field);
  if (refs[kind].includes(ref)) return;
  await chrome.storage.session.set({ [PERSONAL_MASK_REFS_KEY]: { ...record, [owner]: { ...refs, [kind]: [...refs[kind], ref] } } });
}

/** The session ended or its client left: stop masking and forget the references. */
export async function endPersonalSessionMasks(owner: string) {
  releasePersonalSessionMasks(owner);
  const record = await readRecord();
  if (!(owner in record)) return;
  const { [owner]: _gone, ...rest } = record;
  await (Object.keys(rest).length
    ? chrome.storage.session.set({ [PERSONAL_MASK_REFS_KEY]: rest })
    : chrome.storage.session.remove(PERSONAL_MASK_REFS_KEY));
}

/** Variants per owner from the record; a vault field that cannot be read is reported as missing. */
async function recordedMasks(vault: () => ReturnType<typeof loadPersonalFields>) {
  const owners = new Map<string, Set<string>>();
  const missing = new Set<string>();
  const record = await readRecord();
  if (!Object.keys(record).length) return { owners, missing };
  const values = await listSessionValues();
  for (const [owner, refs] of Object.entries(record)) {
    const variants = new Set<string>();
    for (const id of refs.session) {
      const entry = values[id];
      if (entry) for (const v of personalMaskVariants({ value: entry.value, type: entry.type })) variants.add(v);
    }
    for (const key of refs.vault) {
      const field = (await vault())?.find(f => versionOf(f) === key);
      if (field) for (const v of personalMaskVariants(field)) variants.add(v);
      else missing.add(key);
    }
    owners.set(owner, variants);
  }
  return { owners, missing };
}

export async function rememberPersonalMask(tabId: number, documentId: string, field: PersonalField, sessionOnly: boolean, owner = '') {
  const key = versionOf(field);
  if (owner) await recordMaskRef(owner, field, sessionOnly);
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
  retainPersonalSessionMasks(owner, variants);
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
  const recorded = await recordedMasks(() => (vault ??= loadPersonalFields()));
  await Promise.all(ids.filter(id => markers[PERSONAL_MASK_TAB + id]).map(async tabId => {
    const [doc] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED', func: documentMasks, args: [],
    }).catch(() => []);
    if (!doc?.result) {
      // A transient injection failure must not expose the previous page.
      const previous = personalMasksByTab.get(tabId);
      if (tabs.some(t => t.id === tabId && /^https?:/.test(t.url ?? ''))) {
        if (previous) next.set(tabId, previous);
        missing.add(missingOnTab(tabId));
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
  clearDocumentMasks();
  for (const [id, masks] of next) {
    personalMasksByTab.set(id, masks);
    for (const variants of masks.values()) for (const value of variants) personalTextSecrets.add(value);
  }
  for (const [owner, variants] of recorded.owners) retainPersonalSessionMasks(owner, variants);
  for (const id of [...missing, ...recorded.missing]) missingPersonalIds.add(id);
}
