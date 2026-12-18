/**
 * An MCP call and its lane's tabs while it runs (workspaces §3.1, §4): which calls need a tab at
 * all, and what happens when the lane loses a tab mid-call (the user ungrouped or closed it,
 * another lane took it): the call loses it too, and a call working in that very tab, waiting for
 * the user's approval there or not, is stopped.
 */
import type { LaneId, LaneStore, TabId } from '../lib/lane';
import type { LaneScope, LaneScopeSync } from '../lib/bridge/lane-tabs';

/** Tools that read the user's folders or the session's captures only: they never get a tab (§3.1, "첫 브라우저 호출"). */
export const TABLESS_TOOLS: ReadonlySet<string> = new Set(['list_files', 'read_file', 'write_file']);

export const tabTakenAway = (alias: string) =>
  `The user took ${alias} away from this session during the call, so the call was stopped; the action may not have happened. Call list_tabs to see the tabs you have.`;

/** An abort controller that also aborts when `parent` does. */
export function linkedAbort(parent: AbortSignal): { readonly signal: AbortSignal; abort: () => void; dispose: () => void } {
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  if (parent.aborted) abort();
  else parent.addEventListener('abort', abort, { once: true });
  return { signal: ctl.signal, abort, dispose: () => parent.removeEventListener('abort', abort) };
}

export interface LaneTabWatch {
  readonly store: LaneStore;
  readonly lane: LaneId;
  readonly scope: LaneScope & { readonly current: TabId };
  readonly sync: LaneScopeSync;
  /** The tab the call works in left the lane. */
  readonly onCurrentLost: (tab: TabId) => void;
}

/** Takes from the running call every tab its lane loses. Returns the way to stop watching. */
export function watchLaneTabs(w: LaneTabWatch): () => void {
  return w.store.onTabLeft((e) => {
    if (e.lane !== w.lane) return;
    const current = w.scope.current === e.tab;
    if (w.sync.revoke(e.tab, w.scope) && current) w.onCurrentLost(e.tab);
  });
}
