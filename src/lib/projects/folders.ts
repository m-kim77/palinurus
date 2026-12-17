/**
 * Registering folders in projects, from the side panel. Registering is not allowing: a new folder
 * has no remembered rights, so it starts as 'off' in every session.
 */
import { dropProjectHandle, loadStoredHandle, saveProjectHandle, type FolderSource } from '../files/store';
import { loadProjects, registerFolder, removeProject, unregisterFolder } from './store';
import type { FolderConnections, Project, ProjectFolder, ProjectsState } from './types';

export type AddFolderResult = { added: true; state: ProjectsState } | { added: false; reason: 'duplicate' };

export async function sameEntry(a: FileSystemDirectoryHandle, b: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    return await a.isSameEntry(b);
  } catch {
    return false;
  }
}

async function alreadyIn(project: Project, handle: FileSystemDirectoryHandle): Promise<boolean> {
  for (const f of project.folders) {
    const stored = f.handleId ? await loadStoredHandle(f.handleId) : undefined;
    if (stored && (await sameEntry(handle, stored.handle))) return true;
  }
  return false;
}

/**
 * Adds a picked folder to a project unless the project already has that very folder. With
 * `existingHandleId` the handle is one already stored (a connected folder), so nothing new is
 * stored and nothing is deleted if registering fails.
 */
export async function addHandleToProject(projectId: string, handle: FileSystemDirectoryHandle, existingHandleId?: string): Promise<AddFolderResult> {
  const project = (await loadProjects()).projects.find((p) => p.id === projectId);
  if (!project) throw new Error('Unknown project');
  if (await alreadyIn(project, handle)) return { added: false, reason: 'duplicate' };
  const handleId = existingHandleId ?? (await saveProjectHandle(handle));
  try {
    return { added: true, state: (await registerFolder(projectId, { name: handle.name, handleId })).state };
  } catch (e) {
    if (!existingHandleId) await dropProjectHandle(handleId);
    throw e;
  }
}

export async function removeFolderFromProject(projectId: string, folder: ProjectFolder): Promise<ProjectsState> {
  const state = await unregisterFolder(projectId, folder.id);
  if (folder.handleId) await dropProjectHandle(folder.handleId);
  return state;
}

export async function deleteProjectAndHandles(project: Project): Promise<ProjectsState> {
  const state = await removeProject(project.id);
  await Promise.all(project.folders.flatMap((f) => (f.handleId ? [dropProjectHandle(f.handleId)] : [])));
  return state;
}

/** Where a picked folder stands against what is already known. Nothing is stored or changed here. */
export type PickedFolder =
  | { kind: 'new' }
  /** Already connected the old way: registering it reuses that stored handle. */
  | { kind: 'connected'; handleId: string }
  | { kind: 'in-project' }
  | { kind: 'already-picked' };

/** Compares a picked handle by `isSameEntry` with the project's folders, the folders picked but not yet registered, and the connected folders. */
export async function classifyPicked(
  project: Project,
  handle: FileSystemDirectoryHandle,
  staged: readonly FileSystemDirectoryHandle[],
  connected: readonly FolderSource[],
): Promise<PickedFolder> {
  if (await alreadyIn(project, handle)) return { kind: 'in-project' };
  for (const other of staged) if (await sameEntry(handle, other)) return { kind: 'already-picked' };
  for (const c of connected) if (c.kind === 'handle' && c.handle && (await sameEntry(handle, c.handle))) return { kind: 'connected', handleId: c.id };
  return { kind: 'new' };
}

/**
 * How a project folder stands for the session asking: direct chat needs its handle ('cli-only' has none), a CLI needs
 * its path ('chat-only' has none).
 */
export type FolderStatus = 'ok' | 'needs-allow' | 'lost' | 'cli-only' | 'chat-only';

export async function folderStatuses(project: Project): Promise<Record<string, FolderStatus>> {
  const entries = await Promise.all(
    project.folders.map(async (f): Promise<[string, FolderStatus]> => {
      if (!f.handleId) return [f.id, 'cli-only'];
      const stored = await loadStoredHandle(f.handleId);
      return [f.id, !stored ? 'lost' : stored.permission === 'granted' ? 'ok' : 'needs-allow'];
    }),
  );
  return Object.fromEntries(entries);
}

/** Only a folder that is there and allowed counts as connected; anything else cannot get a right. */
export const toConnections = (statuses: Readonly<Record<string, FolderStatus>>): FolderConnections =>
  Object.fromEntries(Object.entries(statuses).map(([id, s]) => [id, s === 'ok' ? 'ok' : 'lost'] as const));

/** How a project's folders stand for a CLI session: only a folder with a path (from the helper's dialog) can be given to it. */
export function cliFolderStatuses(project: Project): Record<string, FolderStatus> {
  return Object.fromEntries(project.folders.map((f) => [f.id, f.path ? 'ok' : 'chat-only'] as const));
}
