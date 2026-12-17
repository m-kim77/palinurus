// What a CLI session keeps of its project and rights across a panel reload (session-screen §6.3, §8), like a chat lane does
// (lane-rights-state.ts). A CLI session outlives the panel (the helper keeps it), so the entry is keyed by the helper's session id
// and lives in chrome.storage.session: it ends with the browser, and with the session. Only ids and levels are stored; the folders'
// paths are read again from the project registry (which alone holds them) when the entry is restored.
import { laneGrant } from '../../lib/files/rights';
import { refreshProjectFolders } from '../../lib/files/store';
import { loadProjects } from '../../lib/projects/store';
import { MAX_REQUEST_ID_BYTES } from '../../lib/native/protocol';
import { buildSessionRights } from '../terminal-protection';
import type { AppliedProject } from './applied-project';
import { parseLaneRights } from './lane-rights-state';
import type { StartedRights } from './session-starts';

export const CLI_RIGHTS_VERSION = 1;
const KEY_PREFIX = 'cli-rights:';

const keyOf = (sessionId: string): string | null =>
  sessionId && sessionId.length <= MAX_REQUEST_ID_BYTES ? `${KEY_PREFIX}${sessionId}` : null;
const idOf = (key: string): string => key.slice(KEY_PREFIX.length);

const area = (): chrome.storage.StorageArea | null => (typeof chrome !== 'undefined' && chrome.storage?.session ? chrome.storage.session : null);

export interface StoredCliStart {
  applied: AppliedProject;
  internet: boolean;
  effort?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What was read back, or null when it is not a valid entry. */
export function parseCliStart(raw: unknown): StoredCliStart | null {
  if (!isRecord(raw) || raw.version !== CLI_RIGHTS_VERSION || typeof raw.internet !== 'boolean') return null;
  if (raw.effort !== undefined && (typeof raw.effort !== 'string' || raw.effort.length > 16)) return null;
  const applied = parseLaneRights({ version: 1, projectId: raw.projectId, rights: raw.rights, sessionVersion: raw.sessionVersion });
  if (!applied) return null;
  return { applied, internet: raw.internet, ...(raw.effort ? { effort: raw.effort } : {}) };
}

/** Keeps what a session started with, for a panel reload. A start without a project has nothing to keep (and drops any old entry). */
export async function saveCliStart(sessionId: string, started: StartedRights): Promise<void> {
  const key = keyOf(sessionId);
  const store = area();
  if (!key || !store) return;
  const { applied } = started;
  if (!applied) {
    await store.remove(key);
    return;
  }
  await store.set({
    [key]: {
      version: CLI_RIGHTS_VERSION,
      projectId: applied.projectId,
      rights: applied.session.rights,
      sessionVersion: applied.session.version,
      internet: started.rights.internet,
      ...(started.effort ? { effort: started.effort } : {}),
    },
  });
}

/** The entries kept for these sessions, by session id. An entry that is not valid is left out. */
export async function loadCliStarts(sessionIds: readonly string[]): Promise<Map<string, StoredCliStart>> {
  const store = area();
  const keys = sessionIds.flatMap((id) => keyOf(id) ?? []);
  if (!store || keys.length === 0) return new Map();
  const data = await store.get(keys);
  return new Map(keys.flatMap((key) => {
    const parsed = parseCliStart(data[key]);
    return parsed ? [[idOf(key), parsed] as const] : [];
  }));
}

/** Forgets the entries of sessions that ended. */
export async function dropCliStarts(sessionIds: readonly string[]): Promise<void> {
  const keys = sessionIds.flatMap((id) => keyOf(id) ?? []);
  if (keys.length > 0) await area()?.remove(keys);
}

/** The ids of every session that has an entry. */
export async function storedCliStartIds(): Promise<string[]> {
  const store = area();
  if (!store) return [];
  return Object.keys(await store.get(null)).filter((k) => k.startsWith(KEY_PREFIX)).map(idOf);
}

/**
 * An entry made ready to grant: the project is read from the registry (an entry whose project is gone is dropped and gives null),
 * its folder handles are resolved so the lane's next file call finds them, and the rights are rebuilt from the project as it is now.
 */
export async function restoreCliStart(sessionId: string, stored: StoredCliStart): Promise<StartedRights | null> {
  const project = (await loadProjects()).projects.find((p) => p.id === stored.applied.projectId);
  if (!project) {
    await dropCliStarts([sessionId]);
    return null;
  }
  await refreshProjectFolders(project.folders.flatMap((f) => (f.handleId ? [f.handleId] : [])));
  return {
    projectName: project.name,
    rights: buildSessionRights(project, stored.applied.session.rights, stored.internet),
    grant: laneGrant(project, stored.applied.session),
    applied: stored.applied,
    ...(stored.effort ? { effort: stored.effort } : {}),
  };
}
