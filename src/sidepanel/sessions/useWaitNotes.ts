/**
 * Tells the user a session waits for them even when its view is not on screen (workspaces §7,
 * session-screen §2.5): the toolbar badge counts every wait, a Chrome notification (when the
 * setting allows) names the session, and clicking it goes to that session and brings its tab to
 * the front. Everything clears when the wait ends. The tab group's red mark comes from the lane
 * itself (lane-group-plan). Off while the session screen is off.
 */
import { useEffect, useRef, useState } from 'react';
import { reportAttention } from '../../lib/badge';
import { noteOwnSwitch } from '../../lib/browser/own-switches';
import type { LaneId, LaneStore } from '../../lib/lane';
import { setLaneNotes } from '../bridge-ask';
import { goToTab } from '../captcha-ask';
import type { StripSource } from './screen-model';
import { allWaits, BADGE_NOTE_PREFIX, diffWaits, isWatching, keepHeld, newRunEnds, noteIdOf, noteMessage, runEndEntry, type RunFacts, type WaitEntry } from './wait-notes';

interface Args {
  enabled: boolean;
  /** The Chrome notification may show (a setting); the badge and the group mark do not depend on it. */
  notify: boolean;
  store: LaneStore;
  /** Every session of the screen, with what it waits for. */
  sources: readonly StripSource[];
  /** The session on screen, if one is. */
  current: LaneId | undefined;
  runs: readonly RunFacts[];
  goTo: (lane: LaneId) => void;
}

/** Brings the session to the screen, and its first tab to the front. */
export function openSession(lane: LaneId, store: Pick<LaneStore, 'tabsOf'>, goTo: (lane: LaneId) => void): void {
  goTo(lane);
  const [tab] = store.tabsOf(lane);
  if (tab === undefined) return;
  void noteOwnSwitch(tab).then(() => goToTab(tab));
}

/** Returns the waits being told: the sessions' own and the held ends of delegated runs. */
export function useWaitNotes({ enabled, notify, store, sources, current, runs, goTo }: Args): { waits: WaitEntry[]; held: WaitEntry[] } {
  // Runs of a delegate lane, by the session that asked: a run's lane is gone by the time its end is seen.
  const parents = useRef(new Map<string, LaneId>());
  const seen = useRef<Set<string> | undefined>(undefined);
  const [held, setHeld] = useState<WaitEntry[]>([]);
  const reported = useRef(new Map<string, WaitEntry>());

  for (const lane of store.list({ live: true })) if (lane.owner.kind === 'delegate') parents.current.set(lane.owner.run, lane.owner.parent);

  // Ended runs are held on the session that asked for them until the user has it on screen. The ones
  // that ended before the panel looked are known, not new.
  useEffect(() => {
    if (!enabled) return;
    if (!seen.current) {
      seen.current = new Set(runs.filter((r) => r.state === 'done').map((r) => r.run));
      return;
    }
    const ends = newRunEnds(runs, seen.current);
    if (ends.length === 0) return;
    const entries = ends.flatMap((end) => {
      seen.current?.add(end.run);
      const lane = parents.current.get(end.run);
      const source = lane ? sources.find((s) => s.lane === lane) : undefined;
      return source ? [runEndEntry(end, source)] : [];
    });
    if (entries.length > 0) setHeld((prev) => [...prev, ...entries]);
  }, [enabled, runs, sources]);

  const known = new Set(sources.map((s) => s.lane));
  const stillHeld = keepHeld(held, current, known);
  useEffect(() => {
    if (stillHeld.length !== held.length) setHeld(stillHeld);
  }, [stillHeld.length, held.length]);

  const waits = enabled ? allWaits(sources, stillHeld) : [];
  const signature = waits.map((w) => w.key).join('|');
  const latest = useRef({ waits, current, notify });
  latest.current = { waits, current, notify };

  useEffect(() => {
    setLaneNotes(enabled);
    return () => setLaneNotes(false);
  }, [enabled]);

  useEffect(() => {
    const { waits: now, current: where, notify: show } = latest.current;
    const { added, removed } = diffWaits(new Set(reported.current.keys()), now);
    for (const key of removed) {
      const gone = reported.current.get(key);
      reported.current.delete(key);
      reportAttention(`${BADGE_NOTE_PREFIX}${key}`, false, true);
      if (gone) void chrome.notifications?.clear(noteIdOf(gone)).catch(() => {});
    }
    for (const entry of added) {
      reported.current.set(entry.key, entry);
      reportAttention(`${BADGE_NOTE_PREFIX}${entry.key}`, true, true);
      if (!show || isWatching(entry, where, document.hasFocus())) continue;
      void chrome.notifications
        ?.create(noteIdOf(entry), { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Palinurus', message: noteMessage(entry), requireInteraction: true })
        .catch(() => {});
    }
  }, [signature]);

  // Everything clears when the screen goes away.
  useEffect(
    () => () => {
      for (const [key, entry] of reported.current) {
        reportAttention(`${BADGE_NOTE_PREFIX}${key}`, false, true);
        void chrome.notifications?.clear(noteIdOf(entry)).catch(() => {});
      }
      reported.current.clear();
    },
    [],
  );

  const open = useRef((_: LaneId) => {});
  open.current = (lane) => openSession(lane, store, goTo);
  useEffect(() => {
    if (!enabled || !chrome.notifications?.onClicked) return;
    const onClicked = (id: string) => {
      const entry = [...reported.current.values()].find((e) => noteIdOf(e) === id);
      if (entry) open.current(entry.lane);
    };
    chrome.notifications.onClicked.addListener(onClicked);
    return () => chrome.notifications.onClicked.removeListener(onClicked);
  }, [enabled]);

  return { waits, held: enabled ? stillHeld : [] };
}
