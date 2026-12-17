/**
 * The Chat top tab's conversation tabs (session-screen §2, §8; workspaces §3.1): one useChat and
 * one Chat per view, each in a lane of its own, with its own saved chat and its own draft. Views
 * that are not shown stay mounted, so a run, its results and an unsent draft survive a look at
 * another view. With the session screen off there is one view and the panel is as it was.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../../lib/i18n';
import { chatClientId, currentSurface, FIRST_VIEW, loadChatViews, storeChatViews, surfaceId, type ChatSurface } from '../../lib/chat-session';
import { forgetClient } from '../../lib/read/store';
import { activeProvider, type Settings } from '../../lib/settings';
import type { FolderSource } from '../../lib/files/store';
import { otherOwner, useChatLane } from '../chat-lane-tabs';
import { BridgeConfirmBar } from '../components/Bridge';
import { Chat } from '../components/Chat';
import { dropChat } from '../components/chatStore';
import { useChat } from '../components/useChat';
import { useLaneTarget } from '../lane-target';
import type { PanelLanes } from '../lanes';
import type { ChatViews } from './chat-views';
import { ExternalSessionScreen } from './ExternalSessionScreen';
import { AllSessionsMenu } from './AllSessionsMenu';
import { orderSessions, sessionDot, sessionStatus, statusLabel, type SessionFacts } from './model';
import { chatPending, sessionFacts } from './screen-model';
import { SessionTabs, type SessionTabItem } from './SessionTabs';
import type { SessionScreen } from './useSessionScreen';
import { WorkTargetBar } from './WorkTargetBar';
import { dropUiState, type SessionRef } from './ui-state';
import { useSessionUiState } from './useSessionUiState';

interface ViewProps {
  views: ChatViews;
  lanes: PanelLanes;
  settings: Settings;
  saveSettings: (s: Settings) => Promise<void>;
  folders: FolderSource[];
  reloadFolders: () => Promise<void>;
  openSettings: (section?: string) => void;
  /** The Chat top tab is open. */
  active: boolean;
  /** The session screen is on: drafts are kept per view across a reopen. */
  enabled: boolean;
  /** The screen's state above the Chat tab (external sessions, cards, strip); absent with the screen off. */
  screen?: SessionScreen;
}

const draftRef = (surface: ChatSurface | null, view: string): SessionRef | null => (surface ? { kind: 'chat', conversationId: surfaceId(surface), viewId: view } : null);

/**
 * A view's draft: kept in session storage per view while the session screen is on (B1), in memory
 * otherwise. Text typed before the saved draft is back is not lost: it is put after the saved draft
 * (on a line of its own when there is one).
 */
function useViewDraft(ref: SessionRef | null): { value: string; set: (text: string) => void } {
  const ui = useSessionUiState(ref);
  const [early, setEarly] = useState('');
  const { ready, draft, setDraft } = ui;
  useEffect(() => {
    if (ready && early) setDraft(draft ? `${draft}\n${early}` : early);
    // Only once the saved draft is back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
  return ready ? { value: draft, set: setDraft } : { value: early, set: setEarly };
}

function ChatSessionView({ view, shown, surface, ...p }: ViewProps & { view: string; shown: boolean; surface: ChatSurface | null }) {
  const { views, lanes, settings, enabled } = p;
  const lane = useChatLane(lanes, activeProvider(settings)?.name, view);
  const target = useLaneTarget(lanes, lane.id, { pinned: lane.pinned });
  const chat = useChat(settings, target, p.folders, lane);
  const draft = useViewDraft(enabled ? draftRef(surface, view) : null);
  // The panel outside the views (tab groups, bridge, approval bar) reads the view's latest hooks.
  useLayoutEffect(() => views.publish({ view, lane, target, chat }));
  // The tab groups follow the lanes' tabs: tell the panel when this view's change.
  const { changed } = lanes;
  const key = target.scopeIds.join(',');
  useEffect(() => changed(), [key, changed]);
  return (
    <div className="chat-view" data-testid={`chat-view-${view}`} style={{ display: shown ? 'contents' : 'none' }}>
      <Chat
        active={p.active && shown}
        shown={shown}
        chat={chat}
        settings={settings}
        saveSettings={p.saveSettings}
        target={target}
        folders={p.folders}
        reloadFolders={p.reloadFolders}
        openSettings={p.openSettings}
        draft={enabled ? draft : undefined}
        ownerOf={(tab) => otherOwner(lanes.store, lane.id, tab)}
      />
    </div>
  );
}

type RowEntry = SessionTabItem & { facts: SessionFacts };

/** The row's sessions: the chat views in order, then the sessions started outside the panel (view only). */
function rowEntries(views: ChatViews, store: PanelLanes['store'], screen: SessionScreen | undefined): RowEntry[] {
  const live = store.list({ live: true });
  const chats = views.list().map((view): RowEntry => {
    const handle = views.get(view);
    const lane = handle && store.get(handle.lane.id);
    const facts = (handle && sessionFacts(live, handle.lane.id, chatPending(handle.chat))) ?? { activity: 'idle' as const, pending: [], done: false };
    return { id: view, name: lane?.name ?? view, color: lane?.color ?? 'grey', dot: sessionDot(facts), status: statusLabel(sessionStatus(facts)), facts };
  });
  const external = (screen?.externalRows ?? []).map((r): RowEntry => ({ id: r.id, name: r.name, color: r.color, dot: sessionDot(r.facts), status: r.status, external: true, facts: r.facts }));
  return [...chats, ...external];
}

/** The session tab row (D1): `■ name ●` per session, ＋ and ▾ on the right, and a close for the shown conversation. */
function SessionRow({ views, store, screen, canAdd, onAdd, onClose }: { views: ChatViews; store: PanelLanes['store']; screen: SessionScreen | undefined; canAdd: boolean; onAdd: () => void; onClose: (view: string) => void }) {
  const [allOpen, setAllOpen] = useState(false);
  const entries = rowEntries(views, store, screen);
  const shown = views.shown;
  const openLane = screen?.openLane;
  const activeId = openLane ?? shown;
  const running = !!views.active()?.chat.running;
  const select = (id: string) => {
    if (views.list().includes(id)) {
      screen?.closeExternal();
      views.show(id);
    } else screen?.openExternal(id);
  };
  return (
    <div className="ss-anchor ss-with-close" data-testid="chat-view-switcher">
      <SessionTabs tabs={entries} activeId={activeId} onSelect={select} onAdd={onAdd} onShowAll={() => setAllOpen((o) => !o)} allOpen={allOpen} hideAdd={!canAdd} />
      {!openLane && shown !== FIRST_VIEW && (
        <button type="button" className="ss-close" data-testid="session-close" title={t('이 대화 탭 닫기', 'Close this conversation tab')} aria-label={t('이 대화 탭 닫기', 'Close this conversation tab')} disabled={running} onClick={() => onClose(shown)}>
          ✕
        </button>
      )}
      {allOpen && (
        <div className="ss-pop">
          <AllSessionsMenu tabs={orderSessions(entries.map((e) => ({ ...e, ...e.facts })))} activeId={activeId} onSelect={select} onClose={() => setAllOpen(false)} />
        </div>
      )}
    </div>
  );
}

export function ChatSessionHost(p: ViewProps) {
  const { views, lanes, enabled } = p;
  const [surface, setSurface] = useState<ChatSurface | null>(null);
  useEffect(() => {
    let live = true;
    currentSurface().then(
      (s) => live && setSurface(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  /** Ends the view's lane (its tabs are let go of) and takes it off the list; its saved chat and draft go too unless kept. */
  const close = (view: string, keepSaved = false) => {
    const handle = views.get(view);
    if (handle?.chat.running) return;
    // The draft's waiting write is cancelled before the view unmounts: its flush must not bring the entry back.
    const ref = !keepSaved && surface ? draftRef(surface, view) : null;
    if (ref) void dropUiState(ref).catch(() => {});
    if (!views.remove(view)) return;
    forgetClient(chatClientId(view));
    if (handle) {
      lanes.store.end(handle.lane.id);
      lanes.store.forget(handle.lane.id);
      lanes.changed();
    }
    if (!keepSaved && surface) void dropChat(surface, view).catch(() => {});
  };
  const list = views.list();
  const listKey = list.join(',');
  const closeRef = useRef(close);
  closeRef.current = close;

  // The views a panel had come back when it is reopened; with the screen off there is only the first.
  useEffect(() => {
    if (!surface) return;
    if (!enabled) return;
    let live = true;
    loadChatViews(surface).then(
      (saved) => live && views.restore(saved),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [surface, enabled, views]);

  // Switched off: the other views go, their chats kept for when it is on again. One that is running
  // stays (with the switcher, so it can be reached) and goes when it has stopped.
  const runningKey = list.filter((v) => views.get(v)?.chat.running).join(',');
  useEffect(() => {
    if (!surface || enabled) return;
    for (const v of views.list().slice(1)) closeRef.current(v, true);
    if (views.list().length === 1) views.show(FIRST_VIEW);
  }, [surface, enabled, views, listKey, runningKey]);

  // The list is kept while the screen is on, so a reopen brings the views back.
  useEffect(() => {
    if (surface && enabled) void storeChatViews(surface, list).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, enabled, listKey]);

  const add = async () => {
    const id = views.nextId();
    // An id that comes back after a reopen starts empty: nothing of a closed view's is left under it.
    if (surface) {
      const ref = draftRef(surface, id);
      await Promise.all([dropChat(surface, id), ref ? dropUiState(ref) : undefined]).catch(() => {});
    }
    views.add(id);
    views.show(id);
  };

  const { screen } = p;
  const openLane = screen?.openLane;
  const shown = views.shown;
  // The session on screen: an external session when one is open, else the shown conversation.
  const shownLane = openLane ?? views.active()?.lane.id;
  return (
    <>
      {(enabled || list.length > 1) && <SessionRow views={views} store={lanes.store} screen={screen} canAdd={enabled} onAdd={() => void add()} onClose={(v) => close(v)} />}
      {enabled && shownLane && <WorkTargetBar key={shownLane} lanes={lanes} lane={shownLane} />}
      {enabled && screen && <BridgeConfirmBar bridge={screen.bridge} only={screen.cardsFor(shownLane)} />}
      {openLane && screen && <ExternalSessionScreen screen={screen} lane={openLane} />}
      {list.map((v) => (
        <ChatSessionView key={v} {...p} view={v} shown={v === shown && !openLane} surface={surface} />
      ))}
    </>
  );
}
