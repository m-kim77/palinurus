/**
 * The browser tabs the extension itself brought to the front lately (session-screen §6, ws4-plan §3
 * question 9). The panel follows the lane of a tab the user switched to, but not one the extension
 * switched to for its own work. Only a short record is kept; the panel decides what still counts.
 */
export interface OwnSwitch {
  tab: number;
  at: number;
}

let recent: readonly OwnSwitch[] = [];
const KEEP = 16;

/** The extension is about to activate (or has just activated) this tab. */
export function noteOwnSwitch(tab: number, now: number = Date.now()): void {
  recent = [...recent, { tab, at: now }].slice(-KEEP);
}

export function ownSwitches(): readonly OwnSwitch[] {
  return recent;
}

/** Replaces the record with what `followedSession` left of it. */
export function keepOwnSwitches(next: readonly OwnSwitch[]): void {
  recent = next;
}
