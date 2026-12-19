/**
 * The Chat top tab's conversation tabs (session-screen §2, §8; workspaces §3.1): one useChat and
 * one Chat per view, each in a lane of its own, with its own saved chat and its own draft. Views
 * that are not shown stay mounted, so a run, its results and an unsent draft survive a look at
 * another view. With the session screen off there is one view and the panel is as it was.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '../../lib/i18n';
import { startChoice, type AccountCli } from '../../lib/accounts';
import { chatClientId, currentSurface, FIRST_VIEW, loadChatViews, storeChatViews, surfaceId, type ChatSurface } from '../../lib/chat-session';
import { forgetClient } from '../../lib/read/store';
import { listChatSessions } from '../../lib/chats/store';
import { sleep } from '../../lib/timers';
import { activeProvider, type Settings } from '../../lib/settings';
import type { FolderSource } from '../../lib/files/store';
import { otherOwner, useChatLane } from '../chat-lane-tabs';
import { BridgeConfirmBar } from '../components/Bridge';
import { Chat } from '../components/Chat';
import { dropChat } from '../components/chatStore';
import { useChat } from '../components/useChat';
import { useLaneTarget } from '../lane-target';
import type { PanelLanes } from '../lanes';
import type { TerminalController } from '../terminal-hook';
import type { ChatViews } from './chat-views';
import { candidatesFor } from './candidates-input';
import { FirstStart } from './FirstStart';
import { ProjectRow } from './ProjectRow';
import { NewSessionMenu } from './NewSessionMenu';
import type { AccountOf } from './session-accounts';
import { helperIdOf, type CliTab } from './cli-tabs';
import type { NewSessionCandidates } from './newSessionCandidates';
import { ExternalSessionScreen } from './ExternalSessionScreen';
import { AllSessionsMenu, type RecentChat } from './AllSessionsMenu';
import { orderSessions, sessionDot, sessionStatus, statusLabel, type SessionFacts } from './model';
import { chatPending, sessionFacts, waitsForFolder } from './screen-model';
import { SessionContextLine } from './SessionContextLine';
import { SessionPopover } from './SessionPopover';
import { SessionTabs, type SessionTabItem } from './SessionTabs';
import type { SessionScreen } from './useSessionScreen';
import { WorkTargetBar } from './WorkTargetBar';
import { dropLaneRights } from './lane-rights-state';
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
  /** What the ＋ menu and the first-start screen need to offer terminals; absent in tests that have no terminal. */
  cli?: CliStart;
}

/** The terminal side of the ＋ menu: the helper's state, the account of each session, and starting a CLI (which opens the Terminal tab's form). */
export interface CliStart {
  /** `dismissEnded` closes an ended CLI session's tab (never a running one); absent, an ended tab has no ✕. */
  terminal: Pick<TerminalController, 'connectionState' | 'hello' | 'sessions'> & Partial<Pick<TerminalController, 'dismissEnded'>>;
  accountOf: AccountOf;
  onStart: (cli: AccountCli, accountId: string) => void;
  /** The CLI sessions in the session row (G1: the Terminal top tab is gone with the session screen on). Absent: the row has none. */
  view?: CliView;
}

/** The CLI sessions' place in the chat's session row: their tabs, and the terminal screen shown in place of a conversation. */
export interface CliView {
  tabs: readonly CliTab[];
  /** The terminal screen is on show (instead of a conversation or an external session). */
  shown: boolean;
  /** The row id (cli-tabs `tabIdOf`) of the CLI session the terminal screen shows. */
  activeTabId: string | undefined;
  /** Shows the terminal screen on that session (a cli-tabs tab id). */
  show: (tabId: string) => void;
  /** Leaves the terminal screen (a conversation or an external session is shown instead). */
  hide: () => void;
  /** The new-session tabs: CLIs picked in ＋ that have not started; each has its own start form, on its own tab. */
  drafts?: readonly CliDraftTab[];
  /** The new-session tab on show, if one is. */
  shownDraftId?: string;
  showDraft?: (id: string) => void;
  /** Takes that new-session tab away; nothing had started. */
  closeDraft?: (id: string) => void;
}

/** Row ids of CLI sessions carry a prefix: a CLI session id must not be taken for a view or a lane. */
const CLI_ROW = 'cli:';
const cliRowId = (tabId: string): string => `${CLI_ROW}${tabId}`;
/** A new-session tab as the row needs it. */
export interface CliDraftTab {
  id: string;
  cli: AccountCli;
  accountId: string;
}

/** Row ids of new-session tabs carry their own prefix: they are neither a view, a lane nor a CLI session. */
const DRAFT_ROW = 'new-cli:';
const draftRowId = (id: string): string => `${DRAFT_ROW}${id}`;
const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'];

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

function ChatSessionView({ view, shown, surface, onOpenRecent, ...p }: ViewProps & { view: string; shown: boolean; surface: ChatSurface | null; onOpenRecent?: (id: string) => void }) {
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
      {/* Keep the project and tab count on one line until expanded. */}
      {enabled && (
        <SessionContextLine
          lanes={lanes}
          lane={lane.id}
          needsAction={waitsForFolder(sessionFacts(lanes.store.list({ live: true }), lane.id))}
          projectRow={(onProject) => <ProjectRow laneId={lane.id} running={chat.running} connected={p.folders} keepAs={draftRef(surface, view)} onProject={onProject} />}
          targetBar={shown ? <WorkTargetBar key={lane.id} lanes={lanes} lane={lane.id} /> : undefined}
        />
      )}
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
        onOpenRecent={onOpenRecent}
      />
    </div>
  );
}

/** How long a reopened conversation waits for its new tab's chat to be ready, and how often it looks. */
const READY_WAIT_MS = 5000;
const READY_POLL_MS = 50;

type RowEntry = SessionTabItem & { facts: SessionFacts };

const IDLE_FACTS: SessionFacts = { activity: 'idle', pending: [], done: false };

/** The base of a new-session tab's name: the CLI, or the account's name when the CLI has more than one account. */
function draftBase(draft: CliDraftTab, candidates: NewSessionCandidates): string {
  const group = candidates.clis.find((g) => g.cli === draft.cli);
  const account = group?.accounts.find((a) => a.accountId === draft.accountId);
  return (group && group.accounts.length > 1 ? account?.name : group?.label) ?? draft.cli;
}

/** Each new-session tab's name: "새 Codex", numbered ("새 Codex ②") when several tabs would read the same. */
function draftLabels(drafts: readonly CliDraftTab[], candidates: NewSessionCandidates): DraftLabel[] {
  const bases = drafts.map((d) => draftBase(d, candidates));
  return drafts.map((d, i) => {
    const same = bases.filter((b) => b === bases[i]);
    const place = bases.slice(0, i + 1).filter((b) => b === bases[i]).length;
    const name = same.length > 1 ? `${bases[i]} ${CIRCLED[place - 1] ?? place}` : bases[i]!;
    return { id: d.id, name: t(`새 ${name}`, `New ${name}`) };
  });
}

interface DraftLabel {
  id: string;
  name: string;
}

/**
 * The row's sessions: the chat views in order, the CLI sessions, the new-session tab, then the sessions started outside the panel.
 * A ✕ only where closing already ends nothing that runs: a conversation (not while it runs, never the first),
 * an ended CLI session, the new-session tab. A running CLI session is ended from its own menu, and an external one is not the panel's to close.
 */
function rowEntries(views: ChatViews, store: PanelLanes['store'], screen: SessionScreen | undefined, cli: CliView | undefined, hideFirst: boolean, canDismiss: boolean, drafts: readonly DraftLabel[]): RowEntry[] {
  const live = store.list({ live: true });
  const chats = views.list().filter((view) => !(hideFirst && view === FIRST_VIEW)).map((view): RowEntry => {
    const handle = views.get(view);
    const lane = handle && store.get(handle.lane.id);
    const facts = (handle && sessionFacts(live, handle.lane.id, chatPending(handle.chat))) ?? IDLE_FACTS;
    const running = !!handle?.chat.running;
    return {
      id: view, name: lane?.name ?? view, color: lane?.color ?? 'grey', dot: sessionDot(facts), status: statusLabel(sessionStatus(facts)), facts,
      closable: view !== FIRST_VIEW, closeDisabled: running,
      ...(running ? { closeTitle: t('실행 중에는 닫을 수 없습니다. 먼저 멈추세요.', 'Cannot close while it runs. Stop it first.') } : {}),
    };
  });
  const external = (screen?.externalRows ?? []).map((r): RowEntry => ({ id: r.id, name: r.name, color: r.color, dot: sessionDot(r.facts), status: r.status, external: true, facts: r.facts }));
  const clis = (cli?.tabs ?? []).map((c): RowEntry => ({ id: cliRowId(c.id), name: c.name, color: c.color, dot: c.dot, status: c.status, facts: c.facts, closable: c.ended && canDismiss }));
  const draftTabs = drafts.map((d): RowEntry => ({ id: draftRowId(d.id), name: d.name, color: 'grey', dot: 'none', status: t('시작 전', 'Not started'), facts: IDLE_FACTS, closable: true }));
  return [...chats, ...clis, ...draftTabs, ...external];
}

interface SessionRowProps {
  views: ChatViews;
  store: PanelLanes['store'];
  screen: SessionScreen | undefined;
  cli: CliView | undefined;
  hideFirst: boolean;
  canAdd: boolean;
  onAdd: () => void;
  addMenu?: ReactNode;
  allOpen: boolean;
  onShowAll: () => void;
  onDismiss: () => void;
  /** Closes a conversation view (its lane ends; never while it runs). */
  onClose: (view: string) => void;
  /** Closes an ended CLI session's tab; absent, ended tabs have no ✕. */
  onDismissEnded?: (helperId: string) => void;
  /** The new-session tabs' names. */
  draftLabels?: readonly DraftLabel[];
  onOpenStartSetting: () => void;
  onOpenRecent?: (id: string) => void;
}

/** The session tab row (D1): `■ name ●` per session with a ✕ on hover where closing is safe, ＋ and ▾ on the right. */
function SessionRow({ views, store, screen, cli, hideFirst, canAdd, onAdd, addMenu, allOpen, onShowAll, onDismiss, onClose, onDismissEnded, draftLabels: drafts = [], onOpenStartSetting, onOpenRecent }: SessionRowProps) {
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof listChatSessions>>>([]);
  // The saved direct chats are read when the list opens: another tab of the panel may have saved since.
  useEffect(() => {
    if (!allOpen || !onOpenRecent) return;
    let live = true;
    listChatSessions().then(
      (list) => live && setSaved(list),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [allOpen, onOpenRecent]);
  const recent: RecentChat[] | undefined = onOpenRecent ? saved.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, open: !!views.viewOfSession(s.id) })) : undefined;
  const entries = rowEntries(views, store, screen, cli, hideFirst, !!onDismissEnded, drafts);
  const shown = views.shown;
  const openLane = screen?.openLane;
  const cliShown = !!cli?.shown;
  const cliActive = cli?.shownDraftId ? draftRowId(cli.shownDraftId) : cli?.activeTabId === undefined ? undefined : cliRowId(cli.activeTabId);
  const activeId = cliShown ? cliActive : (openLane ?? shown);
  const select = (id: string) => {
    if (id.startsWith(DRAFT_ROW)) {
      screen?.closeExternal();
      cli?.showDraft?.(id.slice(DRAFT_ROW.length));
      return;
    }
    if (id.startsWith(CLI_ROW)) {
      screen?.closeExternal();
      cli?.show(id.slice(CLI_ROW.length));
      return;
    }
    cli?.hide();
    if (views.list().includes(id)) {
      screen?.closeExternal();
      views.show(id);
    } else screen?.openExternal(id);
  };
  // Only what rowEntries made closable reaches here; each kind closes the way it already could.
  const closeTab = (id: string) => {
    if (id.startsWith(DRAFT_ROW)) return cli?.closeDraft?.(id.slice(DRAFT_ROW.length));
    if (id.startsWith(CLI_ROW)) return onDismissEnded?.(helperIdOf(id.slice(CLI_ROW.length)));
    if (views.list().includes(id)) onClose(id);
  };
  return (
    <div className="ss-anchor" data-testid="chat-view-switcher">
      <SessionTabs tabs={entries} activeId={activeId} onSelect={select} onClose={closeTab} onAdd={onAdd} onShowAll={onShowAll} addOpen={!!addMenu} allOpen={allOpen} hideAdd={!canAdd} />
      {addMenu && <SessionPopover onDismiss={onDismiss}>{addMenu}</SessionPopover>}
      {allOpen && (
        <SessionPopover onDismiss={onDismiss}>
          <AllSessionsMenu tabs={orderSessions(entries.map((e) => ({ ...e, ...e.facts })))} activeId={activeId} onSelect={select} onOpenStartSetting={onOpenStartSetting} recent={recent} onOpenRecent={onOpenRecent} onClose={onDismiss} />
        </SessionPopover>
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
    // The view's lane ends, so its rights go whatever happens to its saved chat.
    const rightsRef = surface ? draftRef(surface, view) : null;
    if (rightsRef) void dropLaneRights(rightsRef).catch(() => {});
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
  // The list is stored only after the restore has settled: storing the first render's list earlier would overwrite the saved one.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    if (!surface) return;
    if (!enabled) return;
    let live = true;
    setRestored(false);
    loadChatViews(surface).then(
      (saved) => {
        if (!live) return;
        views.restore(saved);
        setRestored(true);
      },
      () => live && setRestored(true),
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
    if (surface && enabled && restored) void storeChatViews(surface, list).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [surface, enabled, restored, listKey]);

  // Adds go one after another: a second click's id is taken only once the first view is in, so views
  // come in click order and the last click is the one shown, whatever order their cleanups finish in.
  const addQueue = useRef<Promise<unknown>>(Promise.resolve());
  const add = (): Promise<string> => {
    const added = addQueue.current.then(async () => {
      const id = views.nextId();
      // An id that comes back after a reopen starts empty: nothing of a closed view's is left under it.
      if (surface) {
        const ref = draftRef(surface, id);
        await Promise.all([dropChat(surface, id), ref ? dropUiState(ref) : undefined, ref ? dropLaneRights(ref) : undefined]).catch(() => {});
      }
      views.add(id);
      views.show(id);
      cli?.view?.hide();
      return id;
    });
    addQueue.current = added.catch(() => undefined);
    return added;
  };

  /**
   * A recent conversation (session-screen §7): one already open goes to its tab; a closed one reopens its record
   * only, in the shown tab when that is empty, else in a new tab. Its old folder rights, tabs and approvals do not come back.
   */
  const opening = useRef(new Set<string>());
  const openRecent = async (sessionId: string) => {
    screen?.closeExternal();
    cli?.view?.hide();
    const open = views.viewOfSession(sessionId);
    if (open) return views.show(open);
    if (opening.current.has(sessionId)) return;
    opening.current.add(sessionId);
    try {
      const here = views.active();
      const view = here && here.chat.ready && !here.chat.running && here.chat.items.length === 0 ? here.view : await add();
      for (let waited = 0; waited < READY_WAIT_MS; waited += READY_POLL_MS) {
        const chat = views.get(view)?.chat;
        if (chat?.ready) return await chat.openSession(sessionId);
        await sleep(READY_POLL_MS);
      }
    } finally {
      opening.current.delete(sessionId);
    }
  };

  const { screen, settings, saveSettings, cli } = p;
  // The terminal screen of a CLI session takes the place of the conversations (G1); it is drawn by the panel, under this row.
  const cliShown = !!(enabled && cli?.view?.shown);
  const openLane = cliShown ? undefined : screen?.openLane;
  const shown = views.shown;
  // The session on screen: an external session when one is open, else the shown conversation.
  const shownLane = openLane ?? views.active()?.lane.id;

  // The ＋ menu and the first-start screen offer connected models and, when the helper has them, CLIs with their accounts.
  const [menu, setMenu] = useState<'add' | 'all' | null>(null);
  const dismissMenu = () => setMenu(null);
  const [picked, setPicked] = useState(false);
  const modelId = activeProvider(settings)?.id;
  const candidates = useMemo(
    () => candidatesFor(settings, cli?.terminal ?? { connectionState: 'disconnected', hello: undefined, sessions: [] }, cli?.accountOf, modelId ? { [modelId]: list.length } : {}),
    [settings, cli?.terminal.connectionState, cli?.terminal.hello, cli?.terminal.sessions, cli?.accountOf, modelId, list.length],
  );
  const hasCli = candidates.clis.length > 0;
  const choice = useMemo(
    () => startChoice({
      startWith: settings.startWith,
      accounts: candidates.clis.flatMap((g) => g.accounts.map((a) => ({ id: a.accountId }))),
      providerIds: candidates.models.map((m) => m.providerId),
      activeProviderId: settings.activeProviderId,
    }),
    [settings.startWith, settings.activeProviderId, candidates],
  );
  // Nothing is started yet while the first conversation is empty and no model was picked. A single model with no CLI and no chosen start is no choice: the chat is shown as it was.
  const first = views.get(FIRST_VIEW)?.chat;
  const untouched = !picked && !screen?.externalRows.length && list.length === 1 && !!first && first.ready && first.items.length === 0 && !first.running;
  // A CLI session on show or in the row counts as started: the first-start screen would cover its terminal.
  const cliStarted = cliShown || !!cli?.view?.tabs.length;
  const firstStart = enabled && untouched && !cliStarted && (hasCli || !!settings.startWith) && (candidates.models.length > 0 || hasCli);
  // Started with a CLI only: the empty first conversation is no tab of the row until a model is picked (as on the first-start screen).
  const hideFirst = enabled && untouched && cliStarted;

  const pickModel = (providerId: string) => {
    dismissMenu();
    setPicked(true);
    // Every conversation tab uses the connection chosen for the panel: picking another one makes it the panel's.
    if (providerId !== modelId) void saveSettings({ ...settings, activeProviderId: providerId });
    // The empty first conversation is the tab a first start opens (also one hidden behind a CLI); later picks add a tab.
    if (hideFirst) {
      cli?.view?.hide();
      views.show(FIRST_VIEW);
    } else if (!firstStart) void add();
  };
  const pickCli = (c: AccountCli, accountId: string) => {
    dismissMenu();
    cli?.onStart(c, accountId);
  };
  const onAdd = () => {
    // One model and no terminal: nothing to choose, so a tab is added at once.
    if (candidates.models.length <= 1 && !hasCli) {
      dismissMenu();
      void add();
    } else setMenu((m) => m === 'add' ? null : 'add');
  };
  const addMenu = menu === 'add' ? (
    <NewSessionMenu
      candidates={candidates}
      onPickModel={pickModel}
      onPickCli={pickCli}
      onOpenModelSettings={() => {
        dismissMenu();
        p.openSettings('models');
      }}
      onClose={dismissMenu}
    />
  ) : undefined;

  return (
    <>
      {firstStart ? (
        <FirstStart
          candidates={candidates}
          choice={choice}
          onPickModel={pickModel}
          onPickCli={pickCli}
          onOpenModelSettings={() => p.openSettings('models')}
          onOpenStartSetting={() => p.openSettings('start-with')}
        />
      ) : (
        <>
          {(enabled || list.length > 1) && <SessionRow views={views} store={lanes.store} screen={screen} cli={enabled ? cli?.view : undefined} hideFirst={hideFirst} canAdd={enabled} onAdd={onAdd} addMenu={addMenu}
            allOpen={menu === 'all'} onShowAll={() => setMenu((m) => m === 'all' ? null : 'all')} onDismiss={dismissMenu}
            onClose={(v) => close(v)} onDismissEnded={cli?.terminal.dismissEnded} draftLabels={enabled && cli?.view?.drafts ? draftLabels(cli.view.drafts, candidates) : undefined} onOpenStartSetting={() => p.openSettings('start-with')} onOpenRecent={enabled ? openRecent : undefined} />}
          {/* The terminal screen has its own card drawer. */}
          {enabled && screen && !cliShown && <BridgeConfirmBar bridge={screen.bridge} only={screen.cardsFor(shownLane)} />}
          {openLane && screen && <ExternalSessionScreen screen={screen} lanes={lanes} lane={openLane} folders={p.folders} />}
        </>
      )}
      {list.map((v) => (
        <ChatSessionView key={v} {...p} view={v} shown={!firstStart && v === shown && !openLane && !cliShown} surface={surface} onOpenRecent={enabled ? openRecent : undefined} />
      ))}
    </>
  );
}
