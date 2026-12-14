/**
 * "This session only" values store backed by chrome.storage.session.
 * Survives side-panel close/reopen, is wiped when the terminal session ends or Chrome quits,
 * and is restricted to TRUSTED_CONTEXTS (extension pages and service worker only).
 */

export const PERSONAL_MASK_IDS = 'terminalPersonalMaskIds';
export const SESSION_VALUES_KEY = 'terminalSessionValues';

export type SessionFieldType = 'text' | 'name' | 'phone' | 'email' | 'address' | 'date' | 'number';

export interface SessionValueMeta {
  label?: string;
  group?: string;
  type?: SessionFieldType;
  aiVisible?: boolean;
}

export interface SessionValueEntry {
  owner?: string;
  allowedOrigins?: string[];
  value: string;
  label?: string;
  group?: string;
  type?: SessionFieldType;
  aiVisible: boolean;
  updatedAt: string;
}

export interface SessionValueMetaItem {
  key: string;
  label?: string;
  group?: string;
  type?: SessionFieldType;
  aiVisible: boolean;
  updatedAt: string;
}

/** Restricts chrome.storage.session to trusted extension contexts only. */
export async function ensureTrustedSessionAccess(): Promise<void> {
  if (!chrome.storage?.session?.setAccessLevel) return;
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

async function readMap(): Promise<Record<string, SessionValueEntry>> {
  if (!chrome.storage?.session) return {};
  const data = await chrome.storage.session.get(SESSION_VALUES_KEY);
  const raw = data[SESSION_VALUES_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return { ...(raw as Record<string, SessionValueEntry>) };
}

export async function setSessionValue(key: string, value: string, meta?: SessionValueMeta): Promise<void> {
  if (!key) throw new Error('Session value key must be non-empty');
  await ensureTrustedSessionAccess();
  const map = await readMap();
  const entry: SessionValueEntry = {
    value,
    aiVisible: meta?.aiVisible ?? false,
    updatedAt: new Date().toISOString(),
  };
  if (meta?.label !== undefined) entry.label = meta.label;
  if (meta?.group !== undefined) entry.group = meta.group;
  if (meta?.type !== undefined) entry.type = meta.type;
  map[key] = entry;
  await chrome.storage.session.set({ [SESSION_VALUES_KEY]: map });
}

export async function getSessionEntry(key: string): Promise<SessionValueEntry | undefined> {
  const map = await readMap();
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

export async function getSessionValue(key: string): Promise<string | undefined> {
  return (await getSessionEntry(key))?.value;
}

export async function listSessionValues(): Promise<Record<string, SessionValueEntry>> {
  return await readMap();
}

/** Returns stored session value metadata without raw values. */
export async function listSessionValueMeta(): Promise<SessionValueMetaItem[]> {
  const map = await readMap();
  return Object.entries(map).map(([key, entry]) => {
    const item: SessionValueMetaItem = {
      key,
      aiVisible: !!entry.aiVisible,
      updatedAt: entry.updatedAt,
    };
    if (entry.label !== undefined) item.label = entry.label;
    if (entry.group !== undefined) item.group = entry.group;
    if (entry.type !== undefined) item.type = entry.type;
    return item;
  });
}

export async function deleteSessionValue(key: string): Promise<void> {
  const map = await readMap();
  if (!Object.prototype.hasOwnProperty.call(map, key)) return;
  delete map[key];
  if (Object.keys(map).length === 0) {
    await chrome.storage.session.remove(SESSION_VALUES_KEY);
  } else {
    await chrome.storage.session.set({ [SESSION_VALUES_KEY]: map });
  }
}

/** Wipes all session-only values (called when a terminal session ends). */
export async function clearSessionValues(): Promise<void> {
  if (!chrome.storage?.session) return;
  await Promise.all([chrome.storage.session.remove(SESSION_VALUES_KEY), chrome.storage.session.remove(PERSONAL_MASK_IDS)]);
}

/** One write for the whole drawer, scoped to the terminal that asked. */
export async function setSessionValues(fields: readonly (SessionValueEntry & { id: string })[], owner: string, check: () => void): Promise<void> {
  await ensureTrustedSessionAccess();
  const map = await readMap();
  for (const { id, ...entry } of fields) map[id] = { ...entry, owner };
  check();
  await chrome.storage.session.set({ [SESSION_VALUES_KEY]: map });
}

/** Keep only field IDs for rebuilding the panel's masks. Vault values stay inside the ciphertext. */
export async function maskedFieldIds(): Promise<string[]> {
  const ids = (await chrome.storage.session.get(PERSONAL_MASK_IDS))[PERSONAL_MASK_IDS];
  return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
}

export async function rememberMaskedField(id: string, check: () => void): Promise<void> {
  const ids = await maskedFieldIds();
  check();
  if (!ids.includes(id)) await chrome.storage.session.set({ [PERSONAL_MASK_IDS]: [...ids, id] });
}
