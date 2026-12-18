/**
 * Which lane a new popup or window belongs to (workspaces §4.1), as a pure decision over what was
 * observed. When unsure the answer is "unassigned": a tab is never given to a lane by its URL or
 * because its request is the oldest.
 */
import type { LaneId, TabId } from './types';
import type { Ownership } from './owners';

/** A tab seen opening another, with the ownership version it had then. */
export interface PopupOpener {
  readonly tab: TabId;
  readonly version: number;
}

export interface PopupFacts {
  /** The extension made this tab for that lane (the request is tied to the tab id it returned). */
  readonly extensionLane?: LaneId;
  /**
   * The opener the debugger's target-created event named, resolved to a tab id, with the ownership
   * version the tab had at its window-open event (not the one at the time of deciding).
   */
  readonly cdpOpener?: PopupOpener;
  /** Window-open events seen on lane tabs and not yet paired with a window. */
  readonly openEvents: readonly PopupOpener[];
  /** New windows without a known source, this one included. */
  readonly unpairedWindows: number;
  /** The live lanes. */
  readonly lanes: readonly { readonly id: LaneId; readonly running: boolean }[];
  /** Who owns a tab now, and at which version. */
  readonly ownership: (tab: TabId) => Ownership | undefined;
}

export type PopupReason = 'extension' | 'opener' | 'sole-run';
export type UnassignedReason = 'no-evidence' | 'ambiguous' | 'owner-changed' | 'lane-ended' | 'not-sole-run';

export type PopupDecision =
  | { readonly kind: 'assign'; readonly lane: LaneId; readonly reason: PopupReason }
  | { readonly kind: 'unassigned'; readonly reason: UnassignedReason };

const unassigned = (reason: UnassignedReason): PopupDecision => ({ kind: 'unassigned', reason });

function viaOpener(f: PopupFacts, opener: PopupOpener, reason: PopupReason, only?: LaneId): PopupDecision {
  const now = f.ownership(opener.tab);
  if (!now || now.version !== opener.version) return unassigned('owner-changed');
  if (only !== undefined && now.lane !== only) return unassigned('not-sole-run');
  return f.lanes.some((l) => l.id === now.lane) ? { kind: 'assign', lane: now.lane, reason } : unassigned('lane-ended');
}

function byOpenEvent(f: PopupFacts): PopupDecision {
  const [event] = f.openEvents;
  if (!event) return unassigned('no-evidence');
  if (f.openEvents.length > 1 || f.unpairedWindows !== 1) return unassigned('ambiguous');
  const [only, ...others] = f.lanes.filter((l) => l.running);
  if (!only || others.length > 0) return unassigned('not-sole-run');
  return viaOpener(f, event, 'sole-run', only.id);
}

export function decidePopup(f: PopupFacts): PopupDecision {
  if (f.extensionLane !== undefined) {
    return f.lanes.some((l) => l.id === f.extensionLane) ? { kind: 'assign', lane: f.extensionLane, reason: 'extension' } : unassigned('lane-ended');
  }
  const opener = f.cdpOpener;
  if (opener) {
    // The opener decides alone. Events of other tabs say nothing about this popup; only an event of
    // the same tab at another version means the tab changed hands and the source is unclear.
    if (f.openEvents.some((e) => e.tab === opener.tab && e.version !== opener.version)) return unassigned('ambiguous');
    return viaOpener(f, opener, 'opener');
  }
  return byOpenEvent(f);
}
