/** Lane names (workspaces §3.2): the client's name and the smallest number free for that client. */
import type { Lane } from './types';

export const DONE_MARK = '✓';

/** ①…⑳, ㉑…㉟, ㊱…㊿, then "(51)". */
export function numberMark(n: number): string {
  if (n >= 1 && n <= 20) return String.fromCodePoint(0x2460 + n - 1);
  if (n >= 21 && n <= 35) return String.fromCodePoint(0x3251 + n - 21);
  if (n >= 36 && n <= 50) return String.fromCodePoint(0x32b1 + n - 36);
  return `(${n})`;
}

/** The smallest positive number not in `used`. */
export function smallestFree(used: readonly number[]): number {
  const taken = new Set(used);
  let n = 1;
  while (taken.has(n)) n++;
  return n;
}

export function laneName(client: string, n: number): string {
  return `${client} ${numberMark(n)}`;
}

/** The text a lane's tab group shows before any status: its name, with ✓ once ended. */
export function laneTitle(lane: Pick<Lane, 'name' | 'done'>): string {
  return lane.done ? `${lane.name} ${DONE_MARK}` : lane.name;
}
