/**
 * The local folders a delegated run may use (§4.3): only what the user chose for the delegation, and
 * never more than its parent has now. None by default; a parent's right taken back applies at once.
 */
import type { FolderSource } from '../files/store';
import { fromAccess, type RightedFolder } from '../files/rights';

export type FolderAccess = 'none' | 'read' | 'write';

/** A folder and a right to it. */
export interface FolderGrant {
  folder: FolderSource;
  access: FolderAccess;
}

/** What the user chose for one folder of the delegation. */
export interface FolderChoice {
  id: string;
  access: FolderAccess;
}

export interface DelegateScope {
  /** The user's choice per folder id; a folder not listed is not used. */
  folders: readonly FolderChoice[];
  /** The parent's folders and rights as they are now. */
  parent: () => Promise<readonly FolderGrant[]>;
}

const RANK: Record<FolderAccess, number> = { none: 0, read: 1, write: 2 };

const lower = (a: FolderAccess, b: FolderAccess): FolderAccess => (RANK[a] <= RANK[b] ? a : b);

/** The choices that ask for more than the parent has (a folder it does not have counts as none). */
export function beyondParent(choices: readonly FolderChoice[], parent: readonly FolderGrant[]): FolderChoice[] {
  return choices.filter((c) => RANK[c.access] > RANK[parent.find((g) => g.folder.id === c.id)?.access ?? 'none']);
}

/** The folders the run may use now, each with the lower of the two rights. */
export function grantedFolders(choices: readonly FolderChoice[], parent: readonly FolderGrant[]): FolderGrant[] {
  return choices.flatMap((c) => {
    const g = parent.find((p) => p.folder.id === c.id);
    const access = g ? lower(c.access, g.access) : 'none';
    return g && access !== 'none' ? [{ folder: g.folder, access }] : [];
  });
}

/** The folders as the tools take them: read becomes ro, write rw. */
export function toolFolders(grants: readonly FolderGrant[]): RightedFolder[] {
  return fromAccess(grants);
}
