import type { LaneId, TabId } from '../lib/lane';
import { commitNewTab, laneStart, type LanePick } from '../lib/bridge/lane-tabs';
import type { AgentTabSnapshot } from '../lib/browser/agent-tabs';
import type { TargetTab } from './hooks';
import type { PanelLanes } from './lanes';

export const NO_TAB = 'Palinurus has no tab to work in: the user should open a web page in this Chrome window.';

/** The agent-tab limit counts a session's first blank tab like any tab an agent opened. */
export const tabLimitReached = (max: number) => `Agent tab limit reached (${max} tabs open). Close an unused tab and try again.`;

/** Whether one more agent tab fits under the limit; undefined when nothing tracks agent tabs. */
export function agentTabRoom(snap: AgentTabSnapshot | undefined): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  return !snap || snap.count < snap.max ? { ok: true } : { ok: false, error: tabLimitReached(snap.max) };
}

export type LaneRunTabs =
  | {
      readonly ids: readonly TabId[];
      readonly note?: string;
      /** The blank tab opened for the lane, if one was. */
      readonly opened?: TabId;
      /** Where the call starts: a tab the user picked that the lane took just now. */
      readonly current?: TabId;
    }
  | { readonly error: string };

/** The tab the user views, unless it is this extension's own page (the panel opened as a tab). */
function viewedTab(target: TargetTab): TabId | undefined {
  const tab = target.viewing;
  const own = `chrome-extension://${chrome.runtime.id}/`;
  return tab?.id != null && !(tab.url ?? '').startsWith(own) ? tab.id : undefined;
}

/** What the user picked and views, read now (the call may have waited since it began). */
export function pickOf(target: TargetTab, fresh: readonly TabId[] = []): LanePick {
  return { picked: target.currentIds(), viewed: viewedTab(target), fresh };
}

/**
 * A tab a lane took leaves the chat's tabs at once (§3.1 handover): the chat can no longer read
 * or act on it between the session's calls.
 */
export function handOverFromChat(lanes: PanelLanes, target: TargetTab): void {
  const owned = target.currentIds().filter((tab) => lanes.store.ownerOf(tab) !== undefined);
  if (owned.length) target.dropFromScope(owned);
}

/** A blank background tab in the viewed tab's window, for a lane that has none to start in. */
async function openBlank(target: TargetTab): Promise<TabId> {
  const windowId = target.viewing?.windowId;
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(windowId != null ? { windowId } : {}) });
  if (tab.id == null) throw new Error('Chrome did not open the tab.');
  return tab.id;
}

/** Opens the lane's blank tab and makes it the lane's; the agent-tab limit is checked first. */
async function newLaneTab(lanes: PanelLanes, lane: LaneId, target: () => TargetTab, note: string, agentTabs?: () => AgentTabSnapshot): Promise<LaneRunTabs> {
  const room = agentTabRoom(agentTabs?.());
  if (!room.ok) return { error: room.error };
  const opened = await openBlank(target());
  const commit = commitNewTab(lanes.store, lane, opened, pickOf(target()));
  if (commit.kind === 'claimed') return { ids: [opened], note, opened };
  // Nobody's: the lane ended, or it took a tab that came free meanwhile.
  await chrome.tabs.remove(opened).catch(() => undefined);
  return commit.kind === 'gone' ? { error: NO_TAB } : { ids: commit.tabs };
}

/**
 * The tabs a lane's browser call works in. On the lane's first call its first tab is chosen and
 * claimed (§3.1); when the picked and the viewed tab belong to other lanes, or the lane's tabs were
 * all closed, a new tab is opened and the result says so. Tabs the lane takes leave the chat's.
 * `target` is read each time it is needed: the call may have waited (the new tab) since it began.
 */
export async function laneRunTabs(lanes: PanelLanes, lane: LaneId, target: () => TargetTab, agentTabs?: () => AgentTabSnapshot): Promise<LaneRunTabs> {
  // Read and decided in one step, on the panel's target as it is now.
  const now = target();
  const start = laneStart(lanes.store, lane, pickOf(now, now.takePicks()));
  if (start.kind === 'no-tab') return { error: NO_TAB };
  const run = start.kind === 'tabs' ? { ids: start.tabs, current: start.current } : await newLaneTab(lanes, lane, target, start.note, agentTabs);
  // After the new tab's wait too: only the tabs lanes have leave the chat's scope as it is then.
  handOverFromChat(lanes, target());
  lanes.changed();
  return run;
}
