/**
 * Registering folders in projects, from the side panel. Registering is not allowing: a new folder
 * has no remembered rights, so it starts as 'off' in every session.
 */
import { dropProjectHandle, loadStoredHandle, saveProjectHandle } from '../files/store';
import { loadProjects, registerFolder, removeProject, unregisterFolder } from './store';
import type { Project, ProjectFolder, ProjectsState } from './types';

export type AddFolderResult = { added: true; state: ProjectsState } | { added: false; reason: 'duplicate' };

async function sameEntry(a: FileSystemDirectoryHandle, b: FileSystemDirectoryHandle): Promise<boolean> {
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
