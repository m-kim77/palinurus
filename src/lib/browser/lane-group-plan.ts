/**
 * What each tab group should show and hold (workspaces §3.1, §3.2, §7): which tabs go to which
 * group, and each lane group's title and colour. Pure; LaneGroups does the Chrome calls.
 */
import type { GroupColor } from '../activity/brand';
import { APPROVAL_COLOR, DONE_MARK, waitKindLabel, type LaneGroupInput } from '../lane';

/** The chat's group; lane ids are "lane-N", so none is this. */
export const CHAT_KEY = 'chat';

export interface GroupLabel {
  title: string;
  color: GroupColor;
}

/** Waiting turns the group red with "⚠ name · 승인 대기" (or the kind of wait: 도움 필요, 폴더 허용 대기, 막힘, 위임 막힘, 위임 결과); an ended lane shows "name ✓"; else its activity title. */
export function groupLabel(lane: LaneGroupInput): GroupLabel {
  if (lane.label) return { title: lane.label.title, color: lane.label.color };
  if (lane.done) return { title: `${lane.name} ${DONE_MARK}`, color: lane.color };
  if (lane.waiting) return { title: `⚠ ${lane.name} · ${waitKindLabel(lane.waitKind ?? 'approval').toLowerCase()}`, color: APPROVAL_COLOR };
  return { title: lane.title || lane.name, color: lane.color };
}

export interface GroupTarget {
  key: string;
  /** The chat's label comes from the panel (setChatLabel), not from here. */
  label?: GroupLabel;
  done: boolean;
  tabs: number[];
}

export interface PlanInput {
  lanes: readonly LaneGroupInput[];
  chat: readonly number[];
  /** The tabs an ended lane's group already holds (they come from the group, not from the lane). */
  held: (key: string) => readonly number[] | undefined;
  /** The tabs the user took out of a group: they are not put back. */
  left: (key: string) => ReadonlySet<number>;
}

/**
 * One group per live lane, one per ended lane, one for the chat. A tab is in one group only: a
 * live lane's before an ended lane's before the chat's.
 */
export function planGroups({ lanes, chat, held, left }: PlanInput): GroupTarget[] {
  const taken = new Set<number>();
  const take = (key: string, tabs: readonly number[]) => {
    const mine: number[] = [];
    for (const tab of tabs) {
      if (taken.has(tab) || left(key).has(tab)) continue;
      taken.add(tab);
      mine.push(tab);
    }
    return mine;
  };
  const live = lanes.filter((l) => !l.done).map((l) => ({ key: l.id, label: groupLabel(l), done: false, tabs: take(l.id, l.tabIds) }));
  const ended = lanes.filter((l) => l.done).map((l) => ({ key: l.id, label: groupLabel(l), done: true, tabs: take(l.id, held(l.id) ?? l.tabIds) }));
  return [...live, ...ended, { key: CHAT_KEY, done: false, tabs: take(CHAT_KEY, chat) }];
}
