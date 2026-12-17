/** The lane list as immutable state: make, look up, list and end lanes (workspaces §3, §3.1). */
import { FIRST_VIEW } from '../chat-session';
import { pickColor } from './colors';
import { laneName, smallestFree } from './names';
import type { Lane, LaneActivity, LaneColor, LaneId, LaneOwner, LaneSpec, PendingItem, Step } from './types';

export interface LaneRegistry {
  readonly lanes: readonly Lane[];
  /** Lane ids count up and are never reused, so a stale id never names a newer lane. */
  readonly next: number;
}

export const emptyRegistry: LaneRegistry = { lanes: [], next: 1 };

export type LanePatch = Partial<Pick<Lane, 'activity' | 'pending' | 'awaitingTab' | 'firstTabAssigned'>>;

export function isLive(lane: Lane): boolean {
  return !lane.done;
}

export function getLane(reg: LaneRegistry, id: LaneId): Lane | undefined {
  return reg.lanes.find((l) => l.id === id);
}

export function listLanes(reg: LaneRegistry, opts: { live?: boolean } = {}): Lane[] {
  return reg.lanes.filter((l) => opts.live === undefined || isLive(l) === opts.live);
}

function ownerOfSpec(spec: LaneSpec): LaneOwner {
  const { client: _client, ...owner } = spec;
  return owner;
}

/**
 * Whether the lane's tab group takes a lane colour. The first view's tabs are the chat's own group,
 * in the model's colour; every other lane (the other views, sessions, runs) has a group of its own.
 */
function ownsLaneColor(lane: Lane): boolean {
  return !(lane.owner.kind === 'chat' && lane.owner.view === FIRST_VIEW);
}

/** Makes a live lane named and coloured against the live lanes. */
export function openLane(reg: LaneRegistry, spec: LaneSpec): Step<LaneRegistry, Lane> {
  const live = listLanes(reg, { live: true });
  const number = smallestFree(live.filter((l) => l.client === spec.client).map((l) => l.number));
  // The first view's tabs show in the chat's own group, in the model's colour: it uses up no lane colour.
  const color: LaneColor = pickColor(live.filter(ownsLaneColor).map((l) => l.color));
  const lane: Lane = {
    id: `lane-${reg.next}`,
    kind: spec.kind,
    owner: ownerOfSpec(spec),
    client: spec.client,
    number,
    name: laneName(spec.client, number),
    color,
    activity: 'idle',
    pending: [],
    awaitingTab: false,
    firstTabAssigned: false,
    done: false,
  };
  return { state: { lanes: [...reg.lanes, lane], next: reg.next + 1 }, result: lane };
}

function replaceLane(reg: LaneRegistry, lane: Lane): LaneRegistry {
  return { ...reg, lanes: reg.lanes.map((l) => (l.id === lane.id ? lane : l)) };
}

/** Changes a live lane's mutable parts; the name, number and colour are not among them (a chat lane's name: renameChatLane). */
export function patchLane(reg: LaneRegistry, id: LaneId, patch: LanePatch): LaneRegistry {
  const lane = getLane(reg, id);
  if (!lane || lane.done) return reg;
  return replaceLane(reg, { ...lane, ...patch });
}

/**
 * A live chat lane takes a new client name (the chat's model changed, or the settings loaded after
 * the lane was made): its number is the smallest free among that client's other live lanes. Other
 * kinds of lane keep their name for life. The result is whether the name changed.
 */
export function renameChatLane(reg: LaneRegistry, id: LaneId, client: string): Step<LaneRegistry, boolean> {
  const lane = getLane(reg, id);
  if (!lane || lane.done || lane.kind !== 'chat' || lane.client === client || !client) return { state: reg, result: false };
  const others = listLanes(reg, { live: true }).filter((l) => l.id !== id && l.client === client);
  const number = smallestFree(others.map((l) => l.number));
  return { state: replaceLane(reg, { ...lane, client, number, name: laneName(client, number) }), result: true };
}

/** Ends a live lane: pending items go, the lane stays listed as done. The result is the pending items dropped; undefined if there was no live lane. */
export function endLane(reg: LaneRegistry, id: LaneId): Step<LaneRegistry, { lane: Lane; dropped: readonly PendingItem[] } | undefined> {
  const lane = getLane(reg, id);
  if (!lane || lane.done) return { state: reg, result: undefined };
  const ended: Lane = { ...lane, activity: 'idle', pending: [], awaitingTab: false, done: true };
  return { state: replaceLane(reg, ended), result: { lane: ended, dropped: lane.pending } };
}

/** Drops an ended lane from the list, once its ✓ group is gone. A live lane is never dropped. */
export function forgetLane(reg: LaneRegistry, id: LaneId): Step<LaneRegistry, boolean> {
  const lane = getLane(reg, id);
  if (!lane || !lane.done) return { state: reg, result: false };
  return { state: { ...reg, lanes: reg.lanes.filter((l) => l.id !== id) }, result: true };
}

export function addPending(reg: LaneRegistry, id: LaneId, item: PendingItem): LaneRegistry {
  const lane = getLane(reg, id);
  if (!lane || lane.pending.some((p) => p.id === item.id)) return reg;
  return patchLane(reg, id, { pending: [...lane.pending, item] });
}

export function removePending(reg: LaneRegistry, id: LaneId, itemId: string): LaneRegistry {
  const lane = getLane(reg, id);
  if (!lane) return reg;
  return patchLane(reg, id, { pending: lane.pending.filter((p) => p.id !== itemId) });
}

/** What the lane is doing as the user sees it: waiting items make an idle lane "waiting". */
export function activityOf(lane: Lane): LaneActivity {
  return lane.activity === 'idle' && lane.pending.length > 0 ? 'waiting' : lane.activity;
}
