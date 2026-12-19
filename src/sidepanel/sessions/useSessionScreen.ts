/**
 * The session screen's state that lives above the Chat tab (session-screen §2, workspaces §7):
 * which external session is open, the sessions of the row and of the waiting strip, the cards that
 * belong on a screen, and the panel following the lane of a tab the user switches to. Everything
 * is off while the sessionScreen setting is off.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { collectOwnSwitches, keepOwnSwitches, pruneStoredOwnSwitches } from '../../lib/browser/own-switches';
import type { Lane, LaneColor, LaneId } from '../../lib/lane';
import type { BridgeState } from '../bridge';
import type { BridgeCard } from '../card-queue';
import type { PanelLanes } from '../lanes';
import type { TerminalController } from '../terminal-hook';
import type { ChatViews } from './chat-views';
import { followedSession, sessionStatus, statusLabel, type SessionFacts } from './model';
import { useWaitNotes } from './useWaitNotes';
import type { WaitEntry } from './wait-notes';
import { cardBelongsTo, chatPending, laneOfTerminalSession, screenLaneId, sessionFacts, terminalSessionOfLane, waitingStrip, type StripItem, type StripSource } from './screen-model';

/** A session as a row of the session tab row. A chat view's id is its view id, an external session's its lane id. */
export interface ScreenRow {
  id: string;
  lane: LaneId;
  name: string;
  color: LaneColor;
  facts: SessionFacts;
  status: string;
  kind: 'chat' | 'external';
}

export interface SessionScreen {
  /** MCP sessions started outside the panel: view-only tabs after the chat views. */
  externalRows: readonly ScreenRow[];
  /** The external session whose screen is open, if one is. */
  openLane: LaneId | undefined;
  openExternal: (lane: LaneId) => void;
  closeExternal: () => void;
  bridge: BridgeState;
  /** Which cards may show on the screen of session `lane` (workspaces §7.1). */
  cardsFor: (lane: LaneId | undefined) => (card: BridgeCard) => boolean;
  /** Sessions other than the one on screen that wait for the user. */
  strip: readonly StripItem[];
  /** Every wait the sessions have (workspaces §7): the tab groups name the kind of each. */
  waits: readonly WaitEntry[];
  /** Switches the panel to that session (the strip's button): nothing else. */
  goTo: (lane: LaneId) => void;
}

interface Args {
  enabled: boolean;
  lanes: PanelLanes;
  views: ChatViews;
  bridge: BridgeState;
  terminal: TerminalController;
  /** The top tab open. */
  top: 'chat' | 'terminal' | 'auto' | 'network' | 'settings';
  showTop: (tab: 'chat' | 'terminal') => void;
  /** The Chrome notification for a session that waits (the setting). */
  notify?: boolean;
}

const rowOf = (lane: Lane, id: string, facts: SessionFacts, kind: ScreenRow['kind']): ScreenRow => ({
  id,
  lane: lane.id,
  name: lane.name,
  color: lane.color,
  facts,
  status: statusLabel(sessionStatus(facts)),
  kind,
});

export function useSessionScreen({ enabled, lanes, views, bridge, terminal, top, showTop, notify = true }: Args): SessionScreen | undefined {
  const [open, setOpen] = useState<LaneId | undefined>();
  const { store } = lanes;
  const live = store.list({ live: true });

  const chatRows = views.list().flatMap((view): ScreenRow[] => {
    const h = views.get(view);
    const lane = h && store.get(h.lane.id);
    const facts = h && sessionFacts(live, h.lane.id, chatPending(h.chat));
    return lane && facts ? [rowOf(lane, view, facts, 'chat')] : [];
  });
  const callRunning = (lane: LaneId) => bridge.records.some((r) => r.lane === lane && r.status === 'running');
  const externalRows = live.flatMap((lane): ScreenRow[] => {
    if (lane.kind !== 'mcp' || lanes.terminal.has(lane.id)) return [];
    const facts = sessionFacts(live, lane.id, [], { callRunning: callRunning(lane.id) });
    return facts ? [rowOf(lane, lane.id, facts, 'external')] : [];
  });
  const terminalSources = live.flatMap((lane): StripSource[] => {
    const facts = lane.kind === 'mcp' && lanes.terminal.has(lane.id) ? sessionFacts(live, lane.id, [], { callRunning: callRunning(lane.id) }) : undefined;
    return facts ? [{ lane: lane.id, name: lane.name, color: lane.color, facts }] : [];
  });

  // An external session that ended has no screen to show.
  const openLane = open && externalRows.some((r) => r.lane === open) ? open : undefined;
  const shownChatLane = views.active()?.lane.id;
  const terminalLane = laneOfTerminalSession(bridge.records, terminal.selectedSessionId, (s) => store.laneOfTerminalSession(s));
  const current = top === 'chat' ? (openLane ?? shownChatLane) : top === 'terminal' ? terminalLane : undefined;

  const screenOf = useCallback((lane: LaneId) => screenLaneId((id) => store.get(id), lane), [store]);
  const cardsFor = useCallback((lane: LaneId | undefined) => (card: BridgeCard) => cardBelongsTo(card, lane, screenOf), [screenOf]);

  const latest = useRef({ chatRows, externalRows, terminalLanes: terminalSources.map((t) => t.lane), current, bridge, terminal });
  latest.current = { chatRows, externalRows, terminalLanes: terminalSources.map((t) => t.lane), current, bridge, terminal };

  const goTo = useCallback(
    (lane: LaneId) => {
      const { chatRows: chats, externalRows: externals, bridge: b, terminal: term } = latest.current;
      const chat = chats.find((r) => r.lane === lane);
      if (chat) {
        setOpen(undefined);
        views.show(chat.id);
        showTop('chat');
      } else if (externals.some((r) => r.lane === lane)) {
        setOpen(lane);
        showTop('chat');
      } else {
        const session = terminalSessionOfLane(b.records, lane, (l) => store.terminalSessionOf(l));
        if (session) term.selectSession(session);
        showTop('terminal');
      }
    },
    [views, showTop],
  );

  const { waits, held } = useWaitNotes({ enabled, notify, store, sources: [...chatRows, ...externalRows, ...terminalSources], current, runs: bridge.delegates.runs, goTo });
  const strip = enabled ? waitingStrip([...chatRows, ...externalRows, ...terminalSources], current, held) : [];

  // The panel follows the lane of a tab the user switched to; the extension's own switches are not the user's.
  useEffect(() => {
    if (!enabled || !chrome.tabs?.onActivated || !chrome.windows?.getCurrent) return;
    let panelWindow: number | undefined;
    let live = true;
    void chrome.windows.getCurrent().then((w) => {
      if (live) panelWindow = w.id;
    }, () => undefined);
    // Activations are handled one after the other: each one consumes its own-switch record.
    let queue: Promise<void> = Promise.resolve();
    const onActivated = (info: { tabId: number; windowId: number }) => {
      queue = queue.then(() => handle(info)).catch(() => undefined);
    };
    const handle = async (info: { tabId: number; windowId: number }) => {
      if (panelWindow === undefined) return;
      const own = await collectOwnSwitches();
      if (!live) return;
      const { chatRows: chats, externalRows: externals, terminalLanes, current } = latest.current;
      const result = followedSession({
        activated: info.tabId,
        windowId: info.windowId,
        panelWindowId: panelWindow,
        laneOf: (tab) => {
          const owner = store.ownerOf(tab);
          return owner === undefined ? undefined : screenLaneId((id) => store.get(id), owner);
        },
        current,
        sessions: [...chats, ...externals].map((r) => r.lane).concat(terminalLanes),
        own,
        now: Date.now(),
      });
      keepOwnSwitches(result.own);
      void pruneStoredOwnSwitches(result.own);
      if (!result.lane) return;
      goTo(result.lane);
    };
    chrome.tabs.onActivated.addListener(onActivated);
    return () => {
      live = false;
      chrome.tabs.onActivated.removeListener(onActivated);
    };
  }, [enabled, store, goTo]);

  const openExternal = useCallback((lane: LaneId) => setOpen(lane), []);
  const closeExternal = useCallback(() => setOpen(undefined), []);

  if (!enabled) return undefined;
  return { externalRows, openLane, openExternal, closeExternal, bridge, cardsFor, strip, waits, goTo };
}
