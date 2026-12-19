// Which folders of a refused start were not found where they were stored (cli-sandbox §3, ws4-plan C2: a stored path may have
// moved or been deleted since it was picked). The helper lists them itself (reason_code folders_stale, or the panel's own
// check_folders before the start), by the paths the panel sent. A helper that only words its reasons is still understood:
// it names such a folder by its last path segment in the reason, which is read as a fallback. Pure.
import type { ProjectFolder } from '../../lib/projects/types';

/** The ends of the Korean reasons an older helper gives for a folder it cannot open (helper/sandbox/errors.go: not_found, not_directory). */
const GONE_MARKERS = ['폴더가 옮겨졌거나 지워졌습니다', '은(는) 폴더가 아닙니다'] as const;
/** A reason starts with the folder's name in single curly quotes. */
const NAMED = /^‘([^’]+)’/;

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

export interface StaleFolder {
  id: string;
  name: string;
}

/**
 * The project folders that are gone or no longer folders. `stalePaths`, when the helper or the panel's check gave a list,
 * is matched by the exact stored path; without it the reasons are read (older helpers), by the stored path's last segment.
 * `pickedAgain` are folders the user has re-picked since: their stored path is new, so they stay listed by id.
 */
export function staleFolders(
  folders: readonly ProjectFolder[],
  reasons: readonly string[],
  stalePaths?: readonly string[],
  pickedAgain: ReadonlySet<string> = new Set(),
): StaleFolder[] {
  if (stalePaths) {
    const listed = new Set(stalePaths);
    return folders.flatMap((f) => ((f.path && listed.has(f.path)) || pickedAgain.has(f.id) ? [{ id: f.id, name: f.name }] : []));
  }
  const names = new Set(
    reasons.flatMap((reason) => {
      const name = NAMED.exec(reason)?.[1];
      return name && GONE_MARKERS.some((marker) => reason.includes(marker)) ? [name] : [];
    }),
  );
  if (names.size === 0) return [];
  return folders.flatMap((f) => (f.path && names.has(baseName(f.path)) ? [{ id: f.id, name: f.name }] : []));
}
