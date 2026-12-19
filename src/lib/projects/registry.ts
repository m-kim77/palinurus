import { MAX_RIGHTS_FOLDERS } from '../native/protocol';
import { MAX_PROJECTS, type Project, type ProjectFolder, type ProjectsState } from './types';
import { folderName, own, projectName, checkedFolder, validId } from './validate';

function withProject(state: ProjectsState, projectId: string, edit: (p: Project) => Project): ProjectsState {
  return { ...state, projects: state.projects.map((p) => (p.id === projectId ? edit(p) : p)) };
}

function withoutRemembered(state: ProjectsState, projectId: string, folderId?: string): ProjectsState['remembered'] {
  const mine = own(state.remembered, projectId);
  if (!mine) return state.remembered;
  if (folderId === undefined) return Object.fromEntries(Object.entries(state.remembered).filter(([id]) => id !== projectId));
  return { ...state.remembered, [projectId]: Object.fromEntries(Object.entries(mine).filter(([id]) => id !== folderId)) };
}

/** A new project has no folders, so nothing is allowed. */
export function addProject(state: ProjectsState, id: string, rawName: string): ProjectsState {
  const name = projectName(rawName);
  if (!name) throw new Error('Project name is empty or too long');
  if (!validId(id) || state.projects.some((p) => p.id === id)) throw new Error('Project id is not usable');
  if (state.projects.length >= MAX_PROJECTS) throw new Error(`At most ${MAX_PROJECTS} projects`);
  return { ...state, projects: [...state.projects, { id, name, folders: [] }] };
}

export function renameProject(state: ProjectsState, projectId: string, rawName: string): ProjectsState {
  const name = projectName(rawName);
  if (!name) throw new Error('Project name is empty or too long');
  return withProject(state, projectId, (p) => ({ ...p, name }));
}

export function deleteProject(state: ProjectsState, projectId: string): ProjectsState {
  return { projects: state.projects.filter((p) => p.id !== projectId), remembered: withoutRemembered(state, projectId) };
}

/**
 * Registers a folder. It starts as 'off': nothing is remembered for it, and anything an earlier folder
 * left under the same id is wiped, so a reused id or number never brings old rights back.
 */
export function addFolder(state: ProjectsState, projectId: string, input: ProjectFolder): ProjectsState {
  const folder = checkedFolder(input);
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) throw new Error('Unknown project');
  if (project.folders.some((f) => f.id === folder.id)) throw new Error('Folder id is already in this project');
  if (project.folders.length >= MAX_RIGHTS_FOLDERS) throw new Error(`At most ${MAX_RIGHTS_FOLDERS} folders per project`);
  const next = withProject(state, projectId, (p) => ({ ...p, folders: [...p.folders, folder] }));
  return { ...next, remembered: withoutRemembered(state, projectId, folder.id) };
}

/**
 * Points a folder at the path the user picked again (its old path was moved or deleted, or the helper resolves it elsewhere now).
 * The folder keeps its id, name and handle, but what was remembered for it is wiped: the new folder may not be the one the user
 * allowed before, so the next sheet starts it at 'off'. Another folder of the project with the same path is refused.
 */
export function repathFolder(state: ProjectsState, projectId: string, folderId: string, path: string): ProjectsState {
  const project = state.projects.find((p) => p.id === projectId);
  const folder = project?.folders.find((f) => f.id === folderId);
  if (!project || !folder) throw new Error('Unknown folder');
  const checked = checkedFolder({ ...folder, path });
  if (project.folders.some((f) => f.id !== folderId && f.path === checked.path)) throw new Error('This folder is already in this project');
  const next = withProject(state, projectId, (p) => ({ ...p, folders: p.folders.map((f) => (f.id === folderId ? checked : f)) }));
  return { ...next, remembered: withoutRemembered(state, projectId, folderId) };
}

export function renameFolder(state: ProjectsState, projectId: string, folderId: string, rawName: string): ProjectsState {
  const name = folderName(rawName);
  if (!name) throw new Error('Folder name is empty or too long');
  return withProject(state, projectId, (p) => ({ ...p, folders: p.folders.map((f) => (f.id === folderId ? { ...f, name } : f)) }));
}

/** Drops the folder and what was remembered for it. */
export function removeFolder(state: ProjectsState, projectId: string, folderId: string): ProjectsState {
  const next = withProject(state, projectId, (p) => ({ ...p, folders: p.folders.filter((f) => f.id !== folderId) }));
  return { ...next, remembered: withoutRemembered(state, projectId, folderId) };
}

export interface FolderLabel {
  id: string;
  label: string;
}

/**
 * The names to show. Folders that share a name (ignoring case) are numbered in registration order:
 * "docs", "docs (2)". The number is only a label. Rights are always kept by id.
 */
export function folderLabels(folders: readonly ProjectFolder[]): FolderLabel[] {
  const taken = new Set<string>();
  return folders.map((f) => {
    let label = f.name;
    for (let n = 2; taken.has(label.toLowerCase()); n++) label = `${f.name} (${n})`;
    taken.add(label.toLowerCase());
    return { id: f.id, label };
  });
}
