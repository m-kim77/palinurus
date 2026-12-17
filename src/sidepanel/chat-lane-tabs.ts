/**
 * The chat and the MCP sessions' lanes (workspaces §3.1, §4): the chat never works in a lane's tab,
 * and a running chat lets go of a tab the moment a lane is given it (the user dragged it into the
 * lane's group). If the chat was working in that tab, its run stops: moving a tab cancels the run
 * that had it.
 */
export interface ChatLanes {
  /** The name of the lane a tab belongs to, if any. */
  nameOf: (tab: number) => string | undefined;
  /** Calls `f` with each tab a lane is given and the lane's name; returns how to stop. */
  onTabTaken: (f: (tab: number, lane: string) => void) => () => void;
}

export const NO_LANES: ChatLanes = { nameOf: () => undefined, onTabTaken: () => () => undefined };

/** What of a running chat's tab scope this needs. */
export interface ChatScope {
  readonly current: number;
  has(tab: number): boolean;
  alias(tab: number): string;
  remove(tab: number): void;
}

/** The tabs of `ids` no lane has: the only ones the chat may work in or keep in its scope. */
export function freeTabs(lanes: ChatLanes, ids: readonly number[]): number[] {
  return ids.filter((id) => lanes.nameOf(id) === undefined);
}

function letGo(scope: ChatScope, tab: number, lane: string, stop: (tab: string, lane: string) => void): void {
  if (!scope.has(tab)) return;
  const working = scope.current === tab;
  const alias = scope.alias(tab);
  scope.remove(tab);
  if (working) stop(alias, lane);
}

export interface ChatRunWatch {
  /** The run's scope is built: tabs given to lanes since the watch began leave it now, later ones at once. */
  attach(scope: ChatScope): void;
  /** The run ended. */
  dispose(): void;
}

/**
 * Watches the lanes for a chat run from the moment it takes the run lock: a tab a lane is given
 * leaves the run's scope; losing the one it works in calls `stop`. Tabs given before the scope is
 * built are let go of when it is attached.
 */
export function watchChatRun(lanes: ChatLanes, stop: (tab: string, lane: string) => void): ChatRunWatch {
  let scope: ChatScope | undefined;
  let early: readonly (readonly [number, string])[] = [];
  const off = lanes.onTabTaken((tab, lane) => {
    if (scope) letGo(scope, tab, lane, stop);
    else early = [...early, [tab, lane]];
  });
  return {
    attach(s) {
      scope = s;
      for (const [tab, lane] of early) letGo(s, tab, lane, stop);
      early = [];
    },
    dispose: off,
  };
}
