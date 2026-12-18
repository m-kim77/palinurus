/**
 * The direct chat runs in a lane of its own (workspaces §3.1, §4): its tabs are its lane's in the
 * panel's lane store, like an MCP session's. A tab is in one lane at most, so the chat never
 * works in a session's tab. A tab the chat loses while it runs (another lane took it, the user
 * took it out of the chat's group) leaves the run; losing the one it works in stops the run.
 */
import { useEffect, useRef } from 'react';
import type { LaneScope, LaneScopeSync } from '../lib/bridge/lane-tabs';
import { FIRST_VIEW } from '../lib/chat-session';
import type { LaneId, LaneStore, TabId, TabLeftEvent } from '../lib/lane';
import { pinnedTabFromSearch } from './lane-scope';
import type { PanelLanes } from './lanes';

/** The panel's first conversation tab: the only one while the session screen is off. */
export const CHAT_VIEW = FIRST_VIEW;

/** The chat's lane, as the chat uses it. */
export interface ChatLane {
  readonly store: LaneStore;
  readonly id: LaneId;
  /** The conversation tab (view) the lane is for: its saved chat and draft are kept under it. */
  readonly view: string;
  /** The tab the panel was opened on (`?tabId=`): it wins over a restored conversation's tabs. Only the first view's. */
  readonly pinned?: TabId;
}

/**
 * Makes the chat lane of conversation tab `view` once, for the view's lifetime: New chat and opening
 * a saved chat go on in the same lane (as they kept the same tab scope before lanes). The views of
 * one panel are lanes of one conversation key, the panel's own; the saved history keeps its own id.
 * The lane is named after `client` (the model), and follows it when it changes: the settings load
 * after the first render, so the lane starts as "Chat" and takes the model's name then.
 */
export function useChatLane(lanes: PanelLanes, client: string | undefined, view: string = CHAT_VIEW): ChatLane {
  const lane = useRef<ChatLane | null>(null);
  const conversation = useRef<string | null>(null);
  conversation.current ??= panelConversation(lanes.store);
  lane.current ??= {
    store: lanes.store,
    id: lanes.store.ensureChat(conversation.current, view, client || 'Chat').id,
    view,
    ...(view === CHAT_VIEW ? { pinned: pinnedTabFromSearch(location.search) } : {}),
  };
  const { id } = lane.current;
  const { store, changed } = lanes;
  useEffect(() => {
    if (client && store.renameChat(id, client)) changed();
  }, [store, id, client, changed]);
  return lane.current;
}

/** The panel's conversation key: one per lane store, so every view of the panel shares it. */
const conversations = new WeakMap<LaneStore, string>();
function panelConversation(store: LaneStore): string {
  let key = conversations.get(store);
  if (!key) {
    key = `panel-${crypto.randomUUID()}`;
    conversations.set(store, key);
  }
  return key;
}

/** The name of the lane other than `lane` that has the tab, if one has it. */
export function otherOwner(store: LaneStore, lane: LaneId, tab: TabId): string | undefined {
  const owner = store.ownerOf(tab);
  return owner === undefined || owner === lane ? undefined : (store.get(owner)?.name ?? owner);
}

/** The tabs of `ids` the lane has: the only ones the chat may start a run in. */
export function ownTabs(store: LaneStore, lane: LaneId, ids: readonly TabId[]): TabId[] {
  return ids.filter((id) => store.ownerOf(id) === lane);
}

/** What of a running chat's tab scope this needs. */
export interface ChatScope extends LaneScope {
  readonly current: number;
  has(tab: number): boolean;
  alias(tab: number): string;
}

export interface ChatRunWatch {
  /** The run's scope is built: tabs lost since the watch began leave it now, later ones at once. */
  attach(scope: ChatScope, sync: LaneScopeSync): void;
  /** The run ended. */
  dispose(): void;
}

/**
 * Watches the chat's lane for a run from the moment it takes the run lock. A tab the lane loses
 * (moved to another lane, or let go of by the user) leaves the run's scope; losing the one it
 * works in calls `stop` with that tab's alias and the lane that took it (none when the user let
 * go of it). A closed tab is the scope's own business, as it was before lanes.
 */
export function watchChatRun(store: LaneStore, lane: LaneId, stop: (tab: string, lane?: string) => void): ChatRunWatch {
  let run: { scope: ChatScope; sync: LaneScopeSync } | undefined;
  let early: TabLeftEvent[] = [];
  const letGo = (e: TabLeftEvent) => {
    if (!run || e.reason === 'closed' || store.ownerOf(e.tab) === lane) return;
    const { scope, sync } = run;
    const working = scope.current === e.tab && scope.has(e.tab);
    const alias = scope.has(e.tab) ? scope.alias(e.tab) : '';
    if (!sync.revoke(e.tab, scope) || !working) return;
    const to = store.ownerOf(e.tab);
    stop(alias, to === undefined ? undefined : (store.get(to)?.name ?? to));
  };
  const off = store.onTabLeft((e) => {
    if (e.lane !== lane) return;
    if (run) letGo(e);
    else early = [...early, e];
  });
  return {
    attach(scope, sync) {
      run = { scope, sync };
      for (const e of early) letGo(e);
      early = [];
    },
    dispose: off,
  };
}
