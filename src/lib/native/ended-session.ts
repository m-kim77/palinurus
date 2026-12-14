/**
 * The last ended terminal session, kept so "Resume" survives a closed panel or a Chrome restart
 * (design 0.1.3 section 2, "세션 수명"). Only ids and a time: no paths, tokens, or output.
 */
export const ENDED_SESSION_KEY = 'terminalEndedSession';

export interface EndedSessionRecord {
  workspace_id: string;
  agent: string;
  ended_at: string;
}

export interface EndedSessionStore {
  load: () => Promise<EndedSessionRecord | null>;
  save: (record: EndedSessionRecord) => Promise<void>;
  clear: () => Promise<void>;
}

function parseRecord(raw: unknown): EndedSessionRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { workspace_id, agent, ended_at } = raw as Record<string, unknown>;
  if (typeof workspace_id !== 'string' || !workspace_id) return null;
  if (typeof agent !== 'string' || !agent) return null;
  if (typeof ended_at !== 'string') return null;
  return { workspace_id, agent, ended_at };
}

function storageArea(): chrome.storage.LocalStorageArea | null {
  return typeof chrome !== 'undefined' && chrome.storage?.local ? chrome.storage.local : null;
}

export const chromeEndedSessionStore: EndedSessionStore = {
  async load() {
    const area = storageArea();
    if (!area) return null;
    const stored = await area.get(ENDED_SESSION_KEY);
    return parseRecord(stored[ENDED_SESSION_KEY]);
  },
  async save(record) {
    const area = storageArea();
    if (!area) return;
    const clean: EndedSessionRecord = {
      workspace_id: record.workspace_id,
      agent: record.agent,
      ended_at: record.ended_at,
    };
    await area.set({ [ENDED_SESSION_KEY]: clean });
  },
  async clear() {
    const area = storageArea();
    if (!area) return;
    await area.remove(ENDED_SESSION_KEY);
  },
};
