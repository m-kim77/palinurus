/**
 * What the file tools may touch (workspaces §3.5). A tool never gets the list of connected folders:
 * it gets `FolderRights`, a function it calls each time it runs, that says which folders the
 * session has now and with which right. `off` folders are not in the answer at all, so a tool
 * cannot tell them from folders that do not exist.
 *
 * Rights belong to a lane (a chat tab, an MCP session). A lane without a project yet, or the
 * panel with the sessionScreen setting off, keeps the old behaviour: every connected folder, read only.
 */
import { getFile, listFiles, matchFolder, projectFolderOf, uniqueNames, type FileEntry, type FolderSource } from './store';
import type { Project, SessionFolderRights } from '../projects/types';

/** ro: list, read, upload to a page. rw: ro plus writing (no file tool writes yet). */
export type FileRight = 'ro' | 'rw';

export interface RightedFolder {
  folder: FolderSource;
  right: FileRight;
}

/** The folders a session may use right now. Read again each time a file tool runs, never kept. */
export type FolderRights = () => readonly RightedFolder[];

export const NO_FOLDERS: FolderRights = () => [];

/** The old behaviour: every connected folder, read only. */
export function readOnlyAll(connected: () => readonly FolderSource[]): FolderRights {
  return () => connected().map((folder) => ({ folder, right: 'ro' as const }));
}

/** A delegated run's grants (scope.ts: read / write) as file rights. */
export function fromAccess(grants: readonly { folder: FolderSource; access: 'none' | 'read' | 'write' }[]): RightedFolder[] {
  return grants.flatMap((g) => (g.access === 'none' ? [] : [{ folder: g.folder, right: g.access === 'write' ? ('rw' as const) : ('ro' as const) }]));
}

// ---------- the rights of a lane ----------

/** One project folder as a lane has it: the stored handle it is found by, and the user's choice. */
export interface LaneFolder {
  sourceId: string;
  level: 'off' | 'ro' | 'rw';
}

export interface LaneGrant {
  projectId: string;
  version: number;
  folders: readonly LaneFolder[];
  /** The lane's saved rights are still being read back: it sees no folder until they are applied. */
  loading?: true;
}

/**
 * A grant that stands for "the saved rights are not back yet". The lane sees no folder while it
 * is set, so a tool call that comes before the restore finishes gets none, not every folder.
 */
export const loadingGrant = (): LaneGrant => ({ projectId: '', version: 0, folders: [], loading: true });

/** The lane's grant from its project and the session rights the user applied. */
export function laneGrant(project: Project, session: SessionFolderRights): LaneGrant {
  return {
    projectId: project.id,
    version: session.version,
    folders: project.folders.map((f) => ({ sourceId: f.handleId ?? f.id, level: session.rights[f.id] ?? 'off' })),
  };
}

let laneGrants: ReadonlyMap<string, LaneGrant> = new Map();
const grantListeners = new Set<() => void>();

/**
 * Calls `listener` after any lane's grant changed (the folders the file tools are offered for depend on the grants, so the
 * tool list an MCP client was given may be out of date). The call is deferred out of whatever set the grant. Returns the unsubscribe.
 */
export function subscribeLaneGrants(listener: () => void): () => void {
  grantListeners.add(listener);
  return () => void grantListeners.delete(listener);
}

function grantsChanged(): void {
  if (grantListeners.size === 0) return;
  queueMicrotask(() => {
    for (const listener of [...grantListeners]) listener();
  });
}

/** Sets or (undefined) clears a lane's rights. Takes effect at the lane's next file tool call. */
export function setLaneGrant(laneId: string, grant: LaneGrant | undefined): void {
  const next = new Map(laneGrants);
  if (grant) next.set(laneId, grant);
  else next.delete(laneId);
  laneGrants = next;
  grantsChanged();
}

export const laneGrantOf = (laneId: string): LaneGrant | undefined => laneGrants.get(laneId);

/** The folders some lane's grant gives right now (each lane's `off` folders and a grant still loading give none). */
export function grantedFolderRights(connected: readonly FolderSource[], projectOnly: (sourceId: string) => FolderSource | undefined = projectFolderOf): RightedFolder[] {
  return [...laneGrants.values()].flatMap((grant) =>
    grant.loading
      ? []
      : grant.folders.flatMap((f) => {
          const folder = f.level === 'off' ? undefined : (connected.find((c) => c.id === f.sourceId) ?? projectOnly(f.sourceId));
          return folder ? [{ folder, right: f.level as FileRight }] : [];
        }),
  );
}

/**
 * What decides whether the file tools are offered to an MCP client (before its lane is known): the connected folders,
 * and any folder a lane's grant gives. Each call still runs with its own lane's rights, never with this list.
 */
export function offeredFolderRights(connected: () => readonly FolderSource[], projectOnly?: (sourceId: string) => FolderSource | undefined): FolderRights {
  return () => [...readOnlyAll(connected)(), ...grantedFolderRights(connected(), projectOnly)];
}

export type NoGrantDefault = 'all-ro' | 'none';

/**
 * What a call with this verified terminal session id gets while its lane has no grant: the panel's
 * own CLI sessions keep every folder read-only, anything else (no id, a refused or spoofed claim,
 * an id the panel did not start) is an external MCP session and gets none.
 */
export function noGrantDefaultFor(verifiedSessionId: string | undefined, ownTerminalSessions: readonly string[]): NoGrantDefault {
  return verifiedSessionId && ownTerminalSessions.includes(verifiedSessionId) ? 'all-ro' : 'none';
}

/**
 * Ties the registry to a lane store: grants of an earlier store are cleared (lane ids restart with
 * each store), and a lane's grant is dropped when the lane ends, so the registry does not grow.
 */
export function releaseGrantsOnEnd(store: { onEnd: (fn: (lane: string) => void) => () => void }): () => void {
  laneGrants = new Map();
  grantsChanged();
  return store.onEnd((lane) => setLaneGrant(lane, undefined));
}

export interface LaneRightsDeps {
  /** The sessionScreen setting, read each time. */
  enabled: () => boolean;
  /** The connected folders as the panel has them now. */
  connected: () => readonly FolderSource[];
  /**
   * What a lane without a grant gets while the setting is on. 'all-ro': every connected folder, read
   * only (chat lanes without a project, the panel's own CLI sessions until they have a grant).
   * 'none': an external MCP session sees no folder until the user grants one. Default 'all-ro'.
   */
  defaultWhenNoGrant?: NoGrantDefault;
  /** Where the lane's grant is found; default: the lane registry. */
  grant?: () => LaneGrant | undefined;
  /** A folder only a project has (not connected), by its stored id; default: what the panel resolved (files/store.ts). */
  projectFolder?: (sourceId: string) => FolderSource | undefined;
}

/**
 * The folders of one lane, resolved at every call: the setting, the lane's grant and the connected
 * folders are all read then. A folder in the grant is found among the connected folders, then among
 * the handles only a project has; one found in neither is simply absent.
 */
export function laneFolderRights(laneId: string | undefined, deps: LaneRightsDeps): FolderRights {
  const all = readOnlyAll(deps.connected);
  return () => {
    if (!deps.enabled()) return all();
    const grant = deps.grant ? deps.grant() : laneId ? laneGrants.get(laneId) : undefined;
    if (!grant) return deps.defaultWhenNoGrant === 'none' ? [] : all();
    if (grant.loading) return [];
    const connected = deps.connected();
    const projectOnly = deps.projectFolder ?? projectFolderOf;
    return grant.folders.flatMap((f) => {
      if (f.level === 'off') return [];
      const folder = connected.find((c) => c.id === f.sourceId) ?? projectOnly(f.sourceId);
      return folder ? [{ folder, right: f.level }] : [];
    });
  };
}

// ---------- what a tool does with them ----------

const RANK: Record<FileRight, number> = { ro: 1, rw: 2 };

/**
 * The lane's folders (never the `off` ones) named once, over the whole list, so each name answers
 * for one folder whatever right is asked for, and a "(2)" never hints at a hidden folder.
 */
function namedRights(rights: FolderRights | undefined): RightedFolder[] {
  const list = rights?.() ?? [];
  const right = new Map(list.map((g) => [g.folder.id, g.right] as const));
  return uniqueNames(list.map((g) => g.folder)).map((folder) => ({ folder, right: right.get(folder.id) ?? 'ro' }));
}

/** The folders that carry at least `need`. */
export function usableFolders(rights: FolderRights | undefined, need: FileRight = 'ro'): FolderSource[] {
  return namedRights(rights).filter((g) => RANK[g.right] >= RANK[need]).map((g) => g.folder);
}

/** Folder names for the system prompt. */
export const folderNames = (rights: FolderRights | undefined): string[] => usableFolders(rights).map((f) => f.name);

export const hasFolders = (rights: FolderRights | undefined): boolean => usableFolders(rights).length > 0;

/** The first segment of a path (the folder name), after the same cleanup the store applies. */
const firstSegment = (path: string): string => path.replace(/\\/g, '/').split('/').map((p) => p.trim()).filter((p) => p && p !== '.')[0] ?? '';

/**
 * A path may only go down: a ".." segment or a NUL anywhere is refused, whatever follows. (Empty
 * and "." segments are dropped by the store, as before. The folder is then chosen among the usable
 * ones by its whole name; "docs2/x" is not "docs".)
 */
function assertInside(path: string): void {
  const parts = path.replace(/\\/g, '/').split('/').map((p) => p.trim());
  if (parts.includes('..') || path.includes('\0')) throw new Error(`The path "${path}" leaves its folder; paths must stay inside a connected folder.`);
}

/** Lists under `path`, over the folders usable now. The one place list_files goes through. */
export async function listFilesWithRights(rights: FolderRights | undefined, path = '', recursive = true, limit = 300): Promise<FileEntry[]> {
  assertInside(path);
  return listFiles(usableFolders(rights), path, recursive, limit);
}

/**
 * The file at `path`, if its folder is usable now with `need`. A folder with a lower right than
 * `need` is named as such; a folder that is off or unknown is "not connected" (it is not revealed).
 */
export async function getFileWithRights(rights: FolderRights | undefined, path: string, need: FileRight = 'ro'): Promise<File> {
  assertInside(path);
  const named = namedRights(rights);
  if (need === 'rw') {
    // The folder the store will pick for this path, by its own matching, and what that folder carries.
    const picked = matchFolder(named.map((g) => g.folder), firstSegment(path));
    const carried = named.find((g) => g.folder.id === picked?.id)?.right;
    if (picked && carried && RANK[carried] < RANK[need]) throw new Error(`Folder "${picked.name}" is read-only for this session.`);
  }
  return getFile(named.map((g) => g.folder), path);
}
