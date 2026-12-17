/**
 * The browser tabs the extension itself brought to the front lately (session-screen §6, ws4-plan §3
 * question 9). The panel follows the lane of a tab the user switched to, but not one the extension
 * switched to for its own work. Only a short record is kept; the panel decides what still counts.
 *
 * The service worker and the panel are separate contexts, so each switch is also written to
 * chrome.storage.session, one key per tab (no read-modify-write between contexts). A caller that
 * switches the tab awaits {@link noteOwnSwitch} first, so the record exists before the browser
 * reports the activation; the panel reads the stored record when it sees one.
 */
export interface OwnSwitch {
  tab: number;
  at: number;
}

let recent: readonly OwnSwitch[] = [];
const KEEP = 16;
const KEY_PREFIX = 'ownSwitch.';

function sessionArea(): chrome.storage.StorageArea | undefined {
  return typeof chrome === 'undefined' ? undefined : chrome.storage?.session;
}

/**
 * The extension is about to activate (or has just activated) this tab. Resolves once the record is
 * stored for the other context; storage trouble never blocks the switch.
 */
export async function noteOwnSwitch(tab: number, now: number = Date.now()): Promise<void> {
  recent = [...recent, { tab, at: now }].slice(-KEEP);
  try {
    await sessionArea()?.set({ [KEY_PREFIX + tab]: now });
  } catch {
    // The in-memory record still serves this context.
  }
}

export function ownSwitches(): readonly OwnSwitch[] {
  return recent;
}

/** Replaces the record with what `followedSession` left of it. */
export function keepOwnSwitches(next: readonly OwnSwitch[]): void {
  recent = next;
}

/** What this context knows plus what other contexts stored, newest record per tab. */
export async function collectOwnSwitches(): Promise<readonly OwnSwitch[]> {
  const stored = await readStored();
  const merged = new Map<number, OwnSwitch>();
  for (const s of [...recent, ...stored]) {
    const known = merged.get(s.tab);
    if (!known || known.at < s.at) merged.set(s.tab, s);
  }
  return [...merged.values()].sort((a, b) => a.at - b.at).slice(-KEEP);
}

/** Drops stored records that `followedSession` consumed or let expire. */
export async function pruneStoredOwnSwitches(kept: readonly OwnSwitch[]): Promise<void> {
  const area = sessionArea();
  if (!area) return;
  try {
    const keep = new Set(kept.map((s) => KEY_PREFIX + s.tab));
    const drop = Object.keys(await area.get(null)).filter((k) => k.startsWith(KEY_PREFIX) && !keep.has(k));
    if (drop.length > 0) await area.remove(drop);
  } catch {
    // A stale record only expires on its own.
  }
}

async function readStored(): Promise<OwnSwitch[]> {
  const area = sessionArea();
  if (!area) return [];
  try {
    const all = await area.get(null);
    return Object.entries(all)
      .filter(([k, v]) => k.startsWith(KEY_PREFIX) && typeof v === 'number')
      .map(([k, v]) => ({ tab: Number(k.slice(KEY_PREFIX.length)), at: v as number }))
      .filter((s) => Number.isInteger(s.tab));
  } catch {
    return [];
  }
}
