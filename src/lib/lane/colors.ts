/** Lane colours (workspaces §3.2): eight, since red is kept for "waiting for approval" (§7). */
import type { GroupColor } from '../activity/brand';
import type { LaneColor } from './types';

export const APPROVAL_COLOR: GroupColor = 'red';

export const LANE_COLORS: readonly LaneColor[] = ['blue', 'green', 'yellow', 'pink', 'purple', 'cyan', 'orange', 'grey'];

/** The first colour no live lane uses; with all eight taken, the least used one (the earliest on a tie). */
export function pickColor(inUse: readonly LaneColor[]): LaneColor {
  const uses = (c: LaneColor) => inUse.filter((x) => x === c).length;
  return LANE_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
}
