import type { FolderConnections, FolderRightLevel, Project, ProjectsState, RightsTarget, SessionFolderRights } from './types';
import { own, validLevel } from './validate';

type Rights = Readonly<Record<string, FolderRightLevel>>;

const connected = (connections: FolderConnections, folderId: string) => own(connections, folderId) === 'ok';

/**
 * The rights to show when a session starts. Only a session the user starts is prefilled, and only
 * from what the user last applied. Delegations and external MCP get no folders. A folder that is
 * new, lost or without permission is 'off'.
 */
export function prefillRights(state: ProjectsState, projectId: string, connections: FolderConnections, target: RightsTarget): Rights {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project || target !== 'session') return {};
  const last = own(state.remembered, projectId) ?? {};
  return Object.fromEntries(project.folders.map((f) => [f.id, connected(connections, f.id) ? own(last, f.id) ?? 'off' : 'off']));
}

/** What the user picked, cut down to the project's folders: unknown ids are dropped, bad values and lost folders become 'off'. */
export function sanitizeRights(project: Project, chosen: Readonly<Record<string, unknown>>, connections: FolderConnections): Rights {
  return Object.fromEntries(
    project.folders.map((f) => {
      const level = own(chosen, f.id);
      return [f.id, connected(connections, f.id) && validLevel(level) ? level : 'off'];
    }),
  );
}

const sameRights = (a: Rights, b: Rights) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => own(b, k) === a[k]);
};

/** The session's rights after a start or apply. The version goes up only when something changed. */
export function nextSessionRights(prev: SessionFolderRights | undefined, projectId: string, rights: Rights): SessionFolderRights {
  if (!prev) return { projectId, rights, version: 1 };
  if (prev.projectId === projectId && sameRights(prev.rights, rights)) return prev;
  return { projectId, rights, version: prev.version + 1 };
}

/** Remembers what was applied for the project. Call it only once the start or apply went through. */
export function rememberApplied(state: ProjectsState, projectId: string, rights: Rights): ProjectsState {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return state;
  const kept = Object.fromEntries(project.folders.map((f) => [f.id, own(rights, f.id) ?? 'off'] as const));
  return { ...state, remembered: { ...state.remembered, [projectId]: kept } };
}

/** Forgets what was remembered for the folders named lost, so reconnecting does not restore an old allow. Other folders are left alone. */
export function forgetLost(state: ProjectsState, projectId: string, lostFolderIds: readonly string[]): ProjectsState {
  const last = own(state.remembered, projectId);
  if (!last) return state;
  const lost = new Set(lostFolderIds);
  const kept = Object.fromEntries(Object.entries(last).filter(([id]) => !lost.has(id)));
  return Object.keys(kept).length === Object.keys(last).length ? state : { ...state, remembered: { ...state.remembered, [projectId]: kept } };
}
