// Which folders of a refused start the helper could not find where they were stored (cli-sandbox §3, ws4-plan C2: a stored
// path may have moved or been deleted since it was picked). The helper names such a folder by its last path segment in the
// reason it gives for the refused protection; the panel has no other way to look at the disk, so it reads that. Pure.
import type { ProjectFolder } from '../../lib/projects/types';

/** The ends of the helper's reasons for a folder it cannot open (helper/sandbox/errors.go: not_found, not_directory). */
const GONE_MARKERS = ['폴더가 옮겨졌거나 지워졌습니다', '은(는) 폴더가 아닙니다'] as const;
/** A reason starts with the folder's name in single curly quotes. */
const NAMED = /^‘([^’]+)’/;

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

export interface StaleFolder {
  id: string;
  name: string;
}

/** The project folders the reasons say are gone or not folders any more, by their stored path's last segment (all that share it). */
export function staleFolders(folders: readonly ProjectFolder[], reasons: readonly string[]): StaleFolder[] {
  const names = new Set(
    reasons.flatMap((reason) => {
      const name = NAMED.exec(reason)?.[1];
      return name && GONE_MARKERS.some((marker) => reason.includes(marker)) ? [name] : [];
    }),
  );
  if (names.size === 0) return [];
  return folders.flatMap((f) => (f.path && names.has(baseName(f.path)) ? [{ id: f.id, name: f.name }] : []));
}
