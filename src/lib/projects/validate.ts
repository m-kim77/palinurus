import { MAX_RIGHTS_FOLDERS, MAX_RIGHTS_PATH_BYTES } from '../native/protocol';
import { EMPTY_PROJECTS, MAX_FOLDER_NAME, MAX_ID_CHARS, MAX_PROJECTS, MAX_PROJECT_NAME, type FolderRightLevel, type Project, type ProjectFolder, type ProjectsState, type RememberedRights } from './types';

const ID = /^[A-Za-z0-9_-]+$/;
/** Control and format characters (newlines, bidi overrides, zero-width marks) could make a name look like something else in the rights sheet. */
const UNSAFE_NAME = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Own property only: an id such as "__proto__" must not reach the prototype. */
export function own<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

export function validId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_ID_CHARS && ID.test(v);
}

export function cleanName(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s && s.length <= max && !UNSAFE_NAME.test(s) ? s : undefined;
}

export const projectName = (v: unknown) => cleanName(v, MAX_PROJECT_NAME);
export const folderName = (v: unknown) => cleanName(v, MAX_FOLDER_NAME);

export function validLevel(v: unknown): v is FolderRightLevel {
  return v === 'off' || v === 'ro' || v === 'rw';
}

/** Same rule the helper protocol applies to a rights path. */
export function validPath(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('/') && !v.includes('\0') && new TextEncoder().encode(v).length <= MAX_RIGHTS_PATH_BYTES;
}

/** Reads a stored folder: a field that does not fit is dropped. For input from the user use checkedFolder. */
export function validFolder(raw: unknown): ProjectFolder | undefined {
  if (!isRecord(raw) || !validId(raw.id)) return undefined;
  const name = folderName(raw.name);
  if (!name) return undefined;
  return {
    id: raw.id,
    name,
    ...(validId(raw.handleId) ? { handleId: raw.handleId } : {}),
    ...(validPath(raw.path) ? { path: raw.path } : {}),
  };
}

/** Input from the user or the helper: anything that does not fit is an error, not a silent drop. */
export function checkedFolder(raw: ProjectFolder): ProjectFolder {
  if (!validId(raw.id)) throw new Error('Folder id is not usable');
  const name = folderName(raw.name);
  if (!name) throw new Error('Folder name is empty, too long or has control characters');
  if (raw.handleId !== undefined && !validId(raw.handleId)) throw new Error('Folder handleId is not usable');
  if (raw.path !== undefined && !validPath(raw.path)) throw new Error('Folder path must be an absolute path of at most 1024 bytes without NUL');
  return { id: raw.id, name, ...(raw.handleId !== undefined ? { handleId: raw.handleId } : {}), ...(raw.path !== undefined ? { path: raw.path } : {}) };
}

function validProject(raw: unknown): Project | undefined {
  if (!isRecord(raw) || !validId(raw.id)) return undefined;
  const name = projectName(raw.name);
  if (!name) return undefined;
  const seen = new Set<string>();
  const folders: ProjectFolder[] = [];
  for (const f of Array.isArray(raw.folders) ? raw.folders : []) {
    const folder = validFolder(f);
    if (!folder || seen.has(folder.id) || folders.length >= MAX_RIGHTS_FOLDERS) continue;
    seen.add(folder.id);
    folders.push(folder);
  }
  return { id: raw.id, name, folders };
}

function rememberedFor(rec: unknown, project: Project): [string, FolderRightLevel][] {
  if (!isRecord(rec)) return [];
  return project.folders.flatMap((f): [string, FolderRightLevel][] => {
    const level = own(rec, f.id);
    return validLevel(level) ? [[f.id, level]] : [];
  });
}

function validRemembered(raw: unknown, projects: readonly Project[]): RememberedRights {
  const stored = isRecord(raw) ? raw : {};
  const entries = projects.map((p) => [p.id, rememberedFor(own(stored, p.id), p)] as const);
  return Object.fromEntries(entries.filter(([, kept]) => kept.length).map(([id, kept]) => [id, Object.fromEntries(kept)]));
}

/** Reads whatever storage returned. Anything that does not fit is dropped; remembered rights only survive for folders that still exist. */
export function validProjectsState(raw: unknown): ProjectsState {
  if (!isRecord(raw) || !Array.isArray(raw.projects)) return EMPTY_PROJECTS;
  const seen = new Set<string>();
  const projects: Project[] = [];
  for (const p of raw.projects) {
    const project = validProject(p);
    if (!project || seen.has(project.id) || projects.length >= MAX_PROJECTS) continue;
    seen.add(project.id);
    projects.push(project);
  }
  return { projects, remembered: validRemembered(raw.remembered, projects) };
}
