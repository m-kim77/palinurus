import type { ProjectsState } from './types';

export interface ProjectBackup {
  id: string;
  name: string;
  folders: { id: string; name: string }[];
}

/**
 * What may leave this browser in an export: names and ids only. Absolute paths and handle keys stay
 * in chrome.storage.local, and so do the remembered rights, because a file must not grant access.
 * Today's backup (BackupButtons) writes settings, permissions and automation only, never this key.
 */
export function projectsForBackup(state: ProjectsState): ProjectBackup[] {
  return state.projects.map((p) => ({ id: p.id, name: p.name, folders: p.folders.map((f) => ({ id: f.id, name: f.name })) }));
}
