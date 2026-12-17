/**
 * "This session only" values store backed by chrome.storage.session.
 * Survives side-panel close/reopen, is wiped when the terminal session ends or Chrome quits,
 * and is restricted to TRUSTED_CONTEXTS (extension pages and service worker only).
 */

export const PERSONAL_MASK_TAB = 'personalMaskTab:';
export const SESSION_VALUES_KEY = 'terminalSessionValues';
/** Which fields each terminal session has masked, so a reopened panel can rebuild its masks. See personal-masks.ts. */
export const PERSONAL_MASK_REFS_KEY = 'personalSessionMaskRefs';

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

/**
 * Wipes session-only values. With an owner, only that terminal session's values and mask references go,
 * so ending or starting one session leaves the others' alone. Without one, everything goes
 * (the helper is gone, or no session is left): that includes values no session owns.
 */
export async function clearSessionValues(owner?: string): Promise<void> {
  if (!chrome.storage?.session) return;
  if (owner === undefined) {
    // The mask record lives and dies with the values it points to.
    await chrome.storage.session.remove([SESSION_VALUES_KEY, PERSONAL_MASK_REFS_KEY]);
    return;
  }
  const data = await chrome.storage.session.get([SESSION_VALUES_KEY, PERSONAL_MASK_REFS_KEY]);
  const values = asRecord(data[SESSION_VALUES_KEY]);
  const refs = asRecord(data[PERSONAL_MASK_REFS_KEY]);
  await store(SESSION_VALUES_KEY, values, Object.fromEntries(Object.entries(values).filter(([, e]) => (e as SessionValueEntry)?.owner !== owner)));
  await store(PERSONAL_MASK_REFS_KEY, refs, Object.fromEntries(Object.entries(refs).filter(([k]) => k !== owner)));
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

async function store(key: string, before: Record<string, unknown>, after: Record<string, unknown>): Promise<void> {
  if (Object.keys(after).length === Object.keys(before).length) return;
  await (Object.keys(after).length ? chrome.storage.session.set({ [key]: after }) : chrome.storage.session.remove(key));
}

/** One write for the whole drawer, scoped to the terminal that asked. */
export async function setSessionValues(fields: readonly (SessionValueEntry & { id: string })[], owner: string, check: () => void): Promise<void> {
  await ensureTrustedSessionAccess();
  const map = await readMap();
  for (const { id, ...entry } of fields) map[id] = { ...entry, owner };
  check();
  await chrome.storage.session.set({ [SESSION_VALUES_KEY]: map });
}
