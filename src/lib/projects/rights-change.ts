/**
 * What may change in a session's folder rights while it works (session-screen §6.3 item 5):
 * rights can only grow when the session is stopped, and taking them back works at once.
 */
import type { FolderRightLevel } from './types';
import { own } from './validate';

type Rights = Readonly<Record<string, FolderRightLevel>>;

const RANK: Record<FolderRightLevel, number> = { off: 0, ro: 1, rw: 2 };

export const levelRank = (level: FolderRightLevel): number => RANK[level];

/** The levels a folder may be changed to: while the session runs, not above what it has now. */
export function levelsAllowed(current: FolderRightLevel, running: boolean): FolderRightLevel[] {
  return (['off', 'ro', 'rw'] as const).filter((l) => !running || RANK[l] <= RANK[current]);
}

export interface LimitedRights {
  /** What to apply: with the session running, no folder above what it has now. */
  rights: Rights;
  /** The folders whose growth was held back (they wait for the session to stop). */
  held: string[];
}

/**
 * The rights to apply for what the user `chosen`, given what the session has (`prev`; a folder it
 * does not have yet counts as 'off'). Stopped: everything chosen goes through. Running: lowering
 * goes through at once, raising is held back at the current level.
 */
export function limitWhileRunning(prev: Rights, chosen: Rights, running: boolean): LimitedRights {
  if (!running) return { rights: chosen, held: [] };
  const held: string[] = [];
  const entries = Object.entries(chosen).map(([id, level]) => {
    const now = own(prev, id) ?? 'off';
    if (RANK[level] <= RANK[now]) return [id, level] as const;
    held.push(id);
    return [id, now] as const;
  });
  return { rights: Object.fromEntries(entries), held };
}
