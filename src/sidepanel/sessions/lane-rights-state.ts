// What a chat view keeps of its project and rights across a panel reload (session-screen §8).
// Lane ids change on a reopen, so the entry is keyed by the conversation and view, like a draft
// (ui-state.ts), and it lives in chrome.storage.session too: it ends with the browser.
// Only ids and levels are stored. A folder's handle is never kept here: it is read again from the
// project registry when the rights are restored.
import { refreshProjectFolders } from '../../lib/files/store';
import type { LaneGrant } from '../../lib/files/rights';
import { loadProjects } from '../../lib/projects/store';
import type { FolderRightLevel, Project, SessionFolderRights } from '../../lib/projects/types';
import { validId, validLevel } from '../../lib/projects/validate';
import type { AppliedProject } from './applied-project';
import { uiStateKey, type SessionRef } from './ui-state';

export const LANE_RIGHTS_VERSION = 1;
const KEY_PREFIX = 'rights:';
/** More folder entries than this is not a project of ours: the entry is refused. */
const MAX_STORED_FOLDERS = 200;

/** The storage key of a chat view's rights, or null when the view has no usable id. */
export function laneRightsKey(ref: SessionRef): string | null {
  const key = ref.kind === 'chat' ? uiStateKey(ref) : null;
  return key && `${KEY_PREFIX}${key.slice('ui:'.length)}`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What was read back, or null when it is not a valid entry (wrong shape, version, level or size). */
export function parseLaneRights(raw: unknown): AppliedProject | null {
  if (!isRecord(raw) || raw.version !== LANE_RIGHTS_VERSION) return null;
  const { projectId, rights, sessionVersion } = raw;
  if (!validId(projectId) || !isRecord(rights)) return null;
  if (typeof sessionVersion !== 'number' || !Number.isInteger(sessionVersion) || sessionVersion < 0) return null;
  const entries = Object.entries(rights);
  if (entries.length > MAX_STORED_FOLDERS) return null;
  const clean: [string, FolderRightLevel][] = [];
  for (const [id, level] of entries) {
    if (!validId(id) || !validLevel(level)) return null;
    clean.push([id, level]);
  }
  return { projectId, session: { projectId, rights: Object.fromEntries(clean), version: sessionVersion } };
}

/** The saved rights of a chat view; null when none are saved or what is saved is not valid. */
export async function loadLaneRights(ref: SessionRef): Promise<AppliedProject | null> {
  const key = laneRightsKey(ref);
  if (!key) return null;
  const data = await chrome.storage.session.get(key);
  return parseLaneRights(data[key]);
}

/** Saves the rights the user applied to a chat view. */
export async function saveLaneRights(ref: SessionRef, applied: AppliedProject): Promise<void> {
  const key = laneRightsKey(ref);
  if (!key) return;
  await chrome.storage.session.set({
    [key]: { version: LANE_RIGHTS_VERSION, projectId: applied.projectId, rights: applied.session.rights, sessionVersion: applied.session.version },
  });
}

/** Removes a chat view's entry; call it when the view closes or its id is taken for a new view. */
export async function dropLaneRights(ref: SessionRef): Promise<void> {
  const key = laneRightsKey(ref);
  if (key) await chrome.storage.session.remove(key);
}

export interface Restored {
  applied: AppliedProject;
  project: Project;
}

/**
 * The view's saved rights, made ready to grant: the project is read from the registry (an entry whose
 * project is gone is dropped and gives null) and its folder handles are resolved, so the lane's next
 * tool call finds them. Null: nothing to restore.
 */
export async function restoreLaneRights(ref: SessionRef): Promise<Restored | null> {
  const saved = await loadLaneRights(ref);
  if (!saved) return null;
  const project = (await loadProjects()).projects.find((p) => p.id === saved.projectId);
  if (!project) {
    await dropLaneRights(ref);
    return null;
  }
  await refreshProjectFolders(project.folders.flatMap((f) => (f.handleId ? [f.handleId] : [])));
  return { applied: saved, project };
}

/** The applied project of a lane whose grant is set, rebuilt from the grant (for a screen that opens on a lane already granted). */
export function appliedFromGrant(project: Project, grant: LaneGrant): AppliedProject {
  const levelOf = new Map(grant.folders.map((f) => [f.sourceId, f.level] as const));
  const rights = Object.fromEntries(project.folders.map((f) => [f.id, levelOf.get(f.handleId ?? f.id) ?? 'off'] as const));
  const session: SessionFolderRights = { projectId: project.id, rights, version: grant.version };
  return { projectId: project.id, session };
}
