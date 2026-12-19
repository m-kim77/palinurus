/** The lane model's shared types (workspaces §3). No Chrome calls live in src/lib/lane/. */
import type { GroupColor } from '../activity/brand';

export type LaneId = string;
export type TabId = number;

/** Chrome's nine group colours, minus red, which only ever marks "waiting for approval" (§3.2). */
export type LaneColor = Exclude<GroupColor, 'red'>;

export type LaneKind = 'chat' | 'mcp' | 'delegate' | 'automation';

/**
 * Who a lane belongs to. A chat lane is one conversation tab (`view`) on a conversation: the
 * conversation id stays the existing history's key, so two tabs on one history are two lanes.
 */
export type LaneOwner =
  | { readonly kind: 'chat'; readonly conversation: string; readonly view: string }
  | { readonly kind: 'mcp'; readonly session: string }
  | { readonly kind: 'delegate'; readonly run: string; readonly parent: LaneId }
  | { readonly kind: 'automation'; readonly run: string };

/** What to create: the owner and the client name the lane's name is built from ("Claude Code"). */
export type LaneSpec = LaneOwner & { readonly client: string };

export type LaneActivity = 'idle' | 'running' | 'waiting' | 'paused';

export type PendingKind = 'approval' | 'folder' | 'help';

/** An approval card, a folder request or a request for the user's help that belongs to one lane. */
export interface PendingItem {
  readonly id: string;
  readonly kind: PendingKind;
}

export interface Lane {
  readonly id: LaneId;
  readonly kind: LaneKind;
  readonly owner: LaneOwner;
  readonly client: string;
  /** The smallest number free among the live lanes of the same client when the lane was made. */
  readonly number: number;
  /** "Claude Code ①"; never changes while the lane lives, except a chat lane's, which follows its model (renameChatLane). */
  readonly name: string;
  readonly color: LaneColor;
  readonly activity: LaneActivity;
  readonly pending: readonly PendingItem[];
  /** The last tab went away: the run stopped and waits for a new tab or an assignment (§4). */
  readonly awaitingTab: boolean;
  /** The first-tab choice was made for this lane (a new tab counts); it is made only once. */
  readonly firstTabAssigned: boolean;
  /** Ended: tabs and pending items are released and the group shows ✓ (§3.1). */
  readonly done: boolean;
}

/** The result of an operation on a table or registry together with the new value. */
export interface Step<S, R> {
  readonly state: S;
  readonly result: R;
}
