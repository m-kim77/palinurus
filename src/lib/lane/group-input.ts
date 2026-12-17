/**
 * What each lane's Chrome tab group shows (workspaces §3.1, §3.2, §7): the lane's name, colour and
 * tabs, whether it waits for the user and whether it ended. Pure: the panel feeds it to LaneGroups.
 */
import type { GroupColor } from '../activity/brand';
import { activityOf } from './registry';
import type { LaneStore } from './store';
import type { LaneId, TabId } from './types';

export interface LaneGroupBase {
  readonly id: LaneId;
  /** "Claude Code ①". */
  readonly name: string;
  readonly color: GroupColor;
  readonly tabIds: readonly TabId[];
  /** An approval, a folder request or a request for help is waiting for the user. */
  readonly waiting: boolean;
  /** Ended: the group stays with a ✓ until the user ungroups it. */
  readonly done: boolean;
}

/** A lane group's input: the base and the title it shows while it is neither waiting nor done. */
export interface LaneGroupInput extends LaneGroupBase {
  /** "Claude Code ① · 클릭 중" while a call runs, the name otherwise. */
  readonly title: string;
  /** A label that replaces the lane's own whatever its state (the panel terminal's CLI keeps "🤖 Pilot ●/!/✓"). */
  readonly label?: { readonly title: string; readonly color: GroupColor };
}

/** The lane's group inputs. Chat lanes are left out: a chat's tabs are the chat's own group, under the chat's label (LaneGroups' chat group). */
export function laneGroupBases(store: LaneStore): LaneGroupBase[] {
  return store
    .list()
    .filter((l) => l.kind !== 'chat')
    .map((l) => ({
      id: l.id,
      name: l.name,
      color: l.color,
      tabIds: store.groupTabs(l.id),
      waiting: !l.done && (l.pending.length > 0 || activityOf(l) === 'waiting'),
      done: l.done,
    }));
}

/**
 * The groups of the panel's other conversation tabs (session-screen §2): the first chat lane's tabs
 * are the chat's own group; each other live chat lane's are a group of their own, under the lane's
 * name, like a session's.
 */
export function chatViewGroupBases(store: LaneStore, first: LaneId | undefined): LaneGroupBase[] {
  return store
    .list({ live: true })
    .filter((l) => l.kind === 'chat' && l.id !== first)
    .map((l) => ({ id: l.id, name: l.name, color: l.color, tabIds: store.tabsOf(l.id), waiting: activityOf(l) === 'waiting', done: false }));
}

/** What a lane is doing now: the verb of its latest tool call ("클릭 중"). */
export interface LaneWork {
  readonly lane?: LaneId;
  readonly verb: string;
}

/** Adds each lane's activity to its title; the last work of a lane is the one shown. */
export function withActivity(bases: readonly LaneGroupBase[], work: readonly LaneWork[]): LaneGroupInput[] {
  return bases.map((b) => {
    const now = work.filter((w) => w.lane === b.id).at(-1);
    return { ...b, title: now ? `${b.name} · ${now.verb}` : b.name };
  });
}

/** The lanes of the panel terminal's CLI show the terminal's background label, as the chat's group did before lanes. */
export function withTerminalLabel(
  inputs: readonly LaneGroupInput[],
  terminal: ReadonlySet<LaneId>,
  label: { readonly title: string; readonly color: GroupColor } | null | undefined,
): LaneGroupInput[] {
  return inputs.map((l) => (label && terminal.has(l.id) ? { ...l, label } : l));
}
