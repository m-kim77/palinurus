/**
 * Keeps the tabs a run uses from being discarded (workspaces §5.2). Every user of a tab (a run's
 * scope, a delegated run that was lent it) holds it under its own owner key; the tab is guarded
 * while anyone holds it. The first holder records the tab's autoDiscardable value and sets it to
 * false; when the last holder leaves, only a value this guard changed is put back, so a tab that was
 * already `false` stays so, and one owner's cleanup never unguards a tab a newer owner still holds.
 */

interface GuardEntry {
  owners: Set<object>;
  /** The first holder's reading of autoDiscardable; set once the tab was looked at. */
  original: boolean | undefined;
  /** This guard set the value to false, so it gives `true` back. */
  changed: boolean;
  /** The first look at the tab and the write are done. */
  settled: boolean;
  setup: Promise<void>;
}

const entries = new Map<number, GuardEntry>();
/** Tabs where the guard could not be set: recorded, never fatal. */
const failures = new Map<number, string>();

function newEntry(tabId: number, owner: object): GuardEntry {
  const entry: GuardEntry = { owners: new Set([owner]), original: undefined, changed: false, settled: false, setup: Promise.resolve() };
  entry.setup = (async () => {
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        failures.set(tabId, 'tab not found');
        return;
      }
      entry.original = tab.autoDiscardable;
      if (tab.autoDiscardable === false) return;
      const updated = await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => null);
      if (updated) entry.changed = true;
      else failures.set(tabId, 'autoDiscardable could not be set');
    } finally {
      entry.settled = true;
    }
  })();
  return entry;
}

/** Gives the value back, if this guard changed it and nobody holds the tab again meanwhile. */
function settleRelease(tabId: number, entry: GuardEntry): void {
  if (entries.get(tabId) !== entry || entry.owners.size > 0) return;
  entries.delete(tabId);
  failures.delete(tabId);
  if (entry.changed) void chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
}

export const tabGuard = {
  /** `owner` starts using the tab. Resolves once the guard is in place; a failure to set it is recorded, not thrown. */
  acquire(tabId: number, owner: object): Promise<void> {
    const entry = entries.get(tabId);
    if (entry) {
      entry.owners.add(owner);
      return entry.setup;
    }
    const fresh = newEntry(tabId, owner);
    entries.set(tabId, fresh);
    return fresh.setup;
  },

  /** `owner` is done with the tab. The last one out puts back only what the guard changed. Releasing a tab one does not hold does nothing. */
  release(tabId: number, owner: object): void {
    const entry = entries.get(tabId);
    if (!entry || !entry.owners.delete(owner) || entry.owners.size > 0) return;
    if (entry.settled) settleRelease(tabId, entry);
    else void entry.setup.then(() => settleRelease(tabId, entry));
  },

  /** The tab goes from one owner to the next: the guard is never down in between, and the old owner's later release is a no-op. */
  handover(tabId: number, from: object, to: object): Promise<void> {
    const done = tabGuard.acquire(tabId, to);
    tabGuard.release(tabId, from);
    return done;
  },

  /** Chrome swapped the tab for another with a new id: `owner`'s hold moves with it, along with what the guard changed. */
  move(oldId: number, newId: number, owner: object): Promise<void> {
    const old = entries.get(oldId);
    if (!old?.owners.has(owner)) return tabGuard.acquire(newId, owner);
    old.owners.delete(owner);
    const target = entries.get(newId);
    if (target) target.owners.add(owner);
    else {
      const moved: GuardEntry = { owners: new Set([owner]), original: old.original, changed: old.changed, settled: false, setup: Promise.resolve() };
      moved.setup = old.setup.then(async () => {
        moved.original = old.original;
        moved.changed = old.changed;
        const ok = await chrome.tabs.update(newId, { autoDiscardable: false }).catch(() => null);
        if (!ok) failures.set(newId, 'autoDiscardable could not be set');
        moved.settled = true;
      });
      entries.set(newId, moved);
    }
    if (old.owners.size === 0) {
      entries.delete(oldId);
      failures.delete(oldId);
    }
    return entries.get(newId)!.setup;
  },

  isGuarded(tabId: number): boolean {
    return (entries.get(tabId)?.owners.size ?? 0) > 0;
  },

  /** Why the guard could not be set on a tab, if it could not. */
  failure(tabId: number): string | undefined {
    return failures.get(tabId);
  },

  /** For tests: forgets everything. */
  reset(): void {
    entries.clear();
    failures.clear();
  },
};
