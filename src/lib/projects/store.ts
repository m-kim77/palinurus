/**
 * Projects and the rights last applied to their folders. Local storage, written only by the side
 * panel. Absolute paths live here and nowhere else: see backup.ts for what an export may carry.
 */
import { addFolder, addProject, deleteProject, removeFolder, renameFolder, renameProject, repathFolder } from './registry';
import { forgetLost, nextSessionRights, prefillRights, rememberApplied, sanitizeRights } from './rights';
import type { FolderConnections, FolderRightLevel, ProjectFolder, ProjectsState, RightsTarget, SessionFolderRights } from './types';
import { validProjectsState } from './validate';

export const PROJECTS_KEY = 'projects';
const LOCK = 'palinurus-projects';

/** One panel at a time changes the projects, so two edits at once are both kept. */
function withLock<T>(job: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? (locks.request(LOCK, job) as Promise<T>) : job();
}

export async function loadProjects(): Promise<ProjectsState> {
  return validProjectsState((await chrome.storage.local.get(PROJECTS_KEY))[PROJECTS_KEY]);
}

async function update(edit: (state: ProjectsState) => ProjectsState): Promise<ProjectsState> {
  return withLock(async () => {
    const next = edit(await loadProjects());
    await chrome.storage.local.set({ [PROJECTS_KEY]: next });
    return next;
  });
}

const newId = () => crypto.randomUUID();

export async function createProject(name: string): Promise<{ id: string; state: ProjectsState }> {
  const id = newId();
  return { id, state: await update((s) => addProject(s, id, name)) };
}

export const setProjectName = (projectId: string, name: string) => update((s) => renameProject(s, projectId, name));
export const removeProject = (projectId: string) => update((s) => deleteProject(s, projectId));

export async function registerFolder(projectId: string, folder: Omit<ProjectFolder, 'id'>): Promise<{ id: string; state: ProjectsState }> {
  const id = newId();
  return { id, state: await update((s) => addFolder(s, projectId, { ...folder, id })) };
}

/** The user picked a folder's place again: the folder (kept by id) now has the helper's canonical path. */
export const repickFolderPath = (projectId: string, folderId: string, path: string) => update((s) => repathFolder(s, projectId, folderId, path));
export const setFolderName = (projectId: string, folderId: string, name: string) => update((s) => renameFolder(s, projectId, folderId, name));
export const unregisterFolder = (projectId: string, folderId: string) => update((s) => removeFolder(s, projectId, folderId));

/** Reads only. Opening a sheet and cancelling it leaves storage as it was. */
export async function loadPrefill(projectId: string, connections: FolderConnections, target: RightsTarget): Promise<Readonly<Record<string, FolderRightLevel>>> {
  return prefillRights(await loadProjects(), projectId, connections, target);
}

/** Call when folders are found lost, so reconnecting later does not bring back an old allow. */
export const forgetLostFolders = (projectId: string, lostFolderIds: readonly string[]) => update((s) => forgetLost(s, projectId, lostFolderIds));

export type PrepareRights = Pick<StartWithRights, 'projectId' | 'chosen' | 'connections' | 'prev'>;

/**
 * The sanitized rights for what the user chose, made into the session's rights, with nothing remembered and nothing started.
 * A CLI start sheet uses this: the choice is remembered by `rememberStartedRights` once the CLI really started.
 */
export async function prepareSessionRights(input: PrepareRights): Promise<SessionFolderRights> {
  const project = (await loadProjects()).projects.find((p) => p.id === input.projectId);
  if (!project) throw new Error('Unknown project');
  return nextSessionRights(input.prev, project.id, sanitizeRights(project, input.chosen, input.connections));
}

/** A session that was started with these rights: they become the project's prefill for its next session. A project that is gone is ignored. */
export const rememberStartedRights = (projectId: string, rights: Readonly<Record<string, FolderRightLevel>>) => update((s) => rememberApplied(s, projectId, rights));

export interface StartWithRights {
  projectId: string;
  /** Only a 'session' the user starts feeds the prefill. Rights given to a delegation or external MCP are never remembered. */
  target: RightsTarget;
  /** What the user picked in the sheet. */
  chosen: Readonly<Record<string, unknown>>;
  connections: FolderConnections;
  /** The session's rights now, when this is an apply and not a first start. */
  prev?: SessionFolderRights;
  /** Starts or applies. If it throws, nothing is remembered. */
  start: (session: SessionFolderRights) => Promise<void>;
}

/**
 * The user confirmed start or apply. The sanitized rights go to `start`, and only when it succeeds
 * (and the target is a session) are they remembered for the project's next session. Cancelling never calls this.
 */
export async function startWithRights(input: StartWithRights): Promise<SessionFolderRights> {
  const project = (await loadProjects()).projects.find((p) => p.id === input.projectId);
  if (!project) throw new Error('Unknown project');
  const rights = sanitizeRights(project, input.chosen, input.connections);
  const session = nextSessionRights(input.prev, project.id, rights);
  await input.start(session);
  if (input.target === 'session') await update((s) => rememberApplied(s, project.id, rights));
  return session;
}
