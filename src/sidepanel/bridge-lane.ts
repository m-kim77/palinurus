import type { LaneId, TabId } from '../lib/lane';
import { laneStart, type LanePick } from '../lib/bridge/lane-tabs';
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
  | { readonly ids: readonly TabId[]; readonly note?: string; readonly opened?: TabId }
  | { readonly error: string };

/** The tab the user views, unless it is this extension's own page (the panel opened as a tab). */
function viewedTab(target: TargetTab): TabId | undefined {
  const tab = target.viewing;
  const own = `chrome-extension://${chrome.runtime.id}/`;
  return tab?.id != null && !(tab.url ?? '').startsWith(own) ? tab.id : undefined;
}

export function pickOf(target: TargetTab): LanePick {
  return { picked: target.scopeIds, viewed: viewedTab(target) };
}

/** A blank background tab in the viewed tab's window, for a lane that has none to start in. */
async function openBlank(target: TargetTab): Promise<TabId> {
  const windowId = target.viewing?.windowId;
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(windowId != null ? { windowId } : {}) });
  if (tab.id == null) throw new Error('Chrome did not open the tab.');
  return tab.id;
}

/**
 * The tabs a lane's call works in. On the lane's first call its first tab is chosen and claimed
 * (§3.1); when the picked and the viewed tab belong to other lanes, or the lane's tabs were all
 * closed, a new tab is opened and the result says so.
 */
export async function laneRunTabs(lanes: PanelLanes, lane: LaneId, target: TargetTab, agentTabs?: () => AgentTabSnapshot): Promise<LaneRunTabs> {
  const start = laneStart(lanes.store, lane, pickOf(target));
  if (start.kind === 'no-tab') return { error: NO_TAB };
  if (start.kind === 'tabs') {
    lanes.changed();
    return { ids: start.tabs };
  }
  const room = agentTabRoom(agentTabs?.());
  if (!room.ok) return { error: room.error };
  const opened = await openBlank(target);
  if (!lanes.store.claim(lane, opened).ok) {
    // The lane ended meanwhile: the blank tab is nobody's.
    await chrome.tabs.remove(opened).catch(() => undefined);
    return { error: NO_TAB };
  }
  lanes.changed();
  return { ids: [opened], note: start.note, opened };
}
