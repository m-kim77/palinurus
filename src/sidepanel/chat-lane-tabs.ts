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

/** While a chat runs: a tab a lane is given leaves its scope; losing the one it works in calls `stop`. */
export function letGoOfTakenTabs(lanes: ChatLanes, scope: ChatScope, stop: (tab: string, lane: string) => void): () => void {
  return lanes.onTabTaken((tab, lane) => {
    if (!scope.has(tab)) return;
    const working = scope.current === tab;
    const alias = scope.alias(tab);
    scope.remove(tab);
    if (working) stop(alias, lane);
  });
}
