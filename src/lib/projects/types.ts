import type { FolderAccess } from '../native/protocol';

/** off: hidden from tools. ro: list, read, upload. rw: ro plus writing. */
export type FolderRightLevel = FolderAccess;

export const MAX_PROJECTS = 50;
export const MAX_PROJECT_NAME = 80;
export const MAX_FOLDER_NAME = 120;
export const MAX_ID_CHARS = 64;

export interface ProjectFolder {
  id: string;
  /** What the picker showed. Two folders may share it: the id tells them apart. */
  name: string;
  /** The key of the Chrome directory handle (files/store.ts) for direct chat. */
  handleId?: string;
  /**
   * Absolute path chosen through the helper's dialog, for CLI sessions. Kept only in
   * chrome.storage.local: never in tool output, logs or backups.
   */
  path?: string;
}

export interface Project {
  id: string;
  name: string;
  folders: ProjectFolder[];
}

/** projectId → folderId → the rights the user last applied. */
export type RememberedRights = Readonly<Record<string, Readonly<Record<string, FolderRightLevel>>>>;

export interface ProjectsState {
  projects: readonly Project[];
  remembered: RememberedRights;
}

export const EMPTY_PROJECTS: ProjectsState = { projects: [], remembered: {} };

/** What one session may use. `version` goes up whenever the rights change. */
export interface SessionFolderRights {
  projectId: string;
  rights: Readonly<Record<string, FolderRightLevel>>;
  version: number;
}

/** folderId → whether the folder is connected and allowed right now. A folder not listed counts as lost. */
export type FolderConnections = Readonly<Record<string, 'ok' | 'lost'>>;

/** Who asks for rights. Only a session the user starts gets them prefilled. */
export type RightsTarget = 'session' | 'delegation' | 'external-mcp';
