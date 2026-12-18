import type { LaneId, TabId } from '../lib/lane';
import { commitNewTab, laneStart, type LanePick } from '../lib/bridge/lane-tabs';
import type { AgentTabSnapshot } from '../lib/browser/agent-tabs';
import type { TargetTab } from './hooks';
import type { PanelLanes } from './lanes';

/** The §3.1 handover moves a tab from the idle chat's lane to the first MCP session's (see lane-tabs). */
export { handOverFromChat } from '../lib/bridge/lane-tabs';

export const NO_TAB_UNPROVEN = 'This call is not proven to come from its MCP session, so it gets no tabs: update the MCP client or relay.';
export const NO_TAB = 'Palinurus has no tab to work in: the user should open a web page in this Chrome window.';

/** The agent-tab limit counts a session's first blank tab like any tab an agent opened. */
export const tabLimitReached = (max: number) => `Agent tab limit reached (${max} tabs open). Close an unused tab and try again.`;

/** Slots under the limit promised to tabs still being opened: calls in different workspaces open tabs at once. */
let reservedSlots = 0;

/**
 * Takes a slot under the agent-tab limit now, before the tab is opened (which is awaited), so two
 * calls that start together cannot both see room for the last tab. `release` gives the slot back
 * once: after the tab is registered with the tracker (it then counts itself), or when opening failed.
 */
export function reserveAgentTab(snap: AgentTabSnapshot | undefined): { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly error: string } {
  if (snap && snap.count + reservedSlots >= snap.max) return { ok: false, error: tabLimitReached(snap.max) };
  reservedSlots += 1;
  let held = true;
  return {
    ok: true,
    release: () => {
      if (!held) return;
      held = false;
      reservedSlots -= 1;
    },
  };
}

/** What a lane's start asks of the agent-tab tracker: its count, and a place to enter a tab it opened. */
export interface AgentTabRoom {
  readonly current: () => AgentTabSnapshot;
  readonly register: (tabId: TabId) => void;
  readonly unregister: (tabId: TabId) => void;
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

/** A blank background tab in the viewed tab's window, for a lane that has none to start in. */
async function openBlank(target: TargetTab): Promise<TabId> {
  const windowId = target.viewing?.windowId;
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(windowId != null ? { windowId } : {}) });
  if (tab.id == null) throw new Error('Chrome did not open the tab.');
  return tab.id;
}

/** Opens the lane's blank tab and makes it the lane's; the agent-tab limit is checked first. */
async function newLaneTab(lanes: PanelLanes, lane: LaneId, target: () => TargetTab, note: string, agentTabs?: AgentTabRoom): Promise<LaneRunTabs> {
  const slot = reserveAgentTab(agentTabs?.current());
  if (!slot.ok) return { error: slot.error };
  try {
    const opened = await openBlank(target());
    // Counted by the tracker in the same step the slot is given back: no call can see the gap.
    agentTabs?.register(opened);
    const commit = commitNewTab(lanes.store, lane, opened, pickOf(target()));
    if (commit.kind === 'claimed') return { ids: [opened], note, opened };
    // Nobody's: the lane ended, or it took a tab that came free meanwhile.
    agentTabs?.unregister(opened);
    await chrome.tabs.remove(opened).catch(() => undefined);
    return commit.kind === 'gone' ? { error: NO_TAB } : { ids: commit.tabs };
  } finally {
    slot.release();
  }
}

/**
 * The tabs a lane's browser call works in. On the lane's first call its first tab is chosen and
 * claimed (§3.1); when the picked and the viewed tab belong to other lanes, or the lane's tabs were
 * all closed, a new tab is opened and the result says so. A tab taken from the idle chat moves out
 * of the chat's lane in the same step (handOverFromChat), so it leaves the chat's tabs at once.
 * `target` is read each time it is needed: the call may have waited (the new tab) since it began.
 */
export async function laneRunTabs(lanes: PanelLanes, lane: LaneId, target: () => TargetTab, agentTabs?: AgentTabRoom): Promise<LaneRunTabs> {
  if (lanes.store.isUnproven(lane)) return { error: NO_TAB_UNPROVEN };
  // Read and decided in one step, on the panel's target as it is now.
  const now = target();
  const start = laneStart(lanes.store, lane, pickOf(now, now.takePicks()));
  if (start.kind === 'no-tab') return { error: NO_TAB };
  const run = start.kind === 'tabs' ? { ids: start.tabs, current: start.current } : await newLaneTab(lanes, lane, target, start.note, agentTabs);
  lanes.changed();
  return run;
}

/** The read tools' and captures' client id of an MCP lane (see ToolContext.clientId): it lasts as long as the lane does. */
export const laneReadClient = (lane: LaneId): string => `mcp:${lane}`;
