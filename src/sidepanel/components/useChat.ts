import { withdrawAsks, type OpenAsks } from '../withdraw-asks';
import { laneStops } from '../lane-stop';
import { tabHealth } from '../../lib/browser/tab-health';
import { captchaAsker, type CaptchaPending } from '../captcha-ask';
import { ActivityReporter } from '../../lib/activity/activity';
import { connectionWorker } from '../../lib/activity/brand';
import { isLocalUrl } from '../../lib/providers/util';
import { outputSecrets, recordedSteps } from '../../lib/agent/tool-output';
import { useEffect, useRef, useState } from 'react';
import type { AgentEvent, StepStatus } from '../../lib/agent/agent';
import { runTask } from '../../lib/agent/split';
import { buildUserTurn, type Attachment } from '../../lib/agent/prompt';
import { liveChatToolContext } from '../../lib/agent/chat-tool-context';
import { newSessionAllowance, type AskKind, type AskOffer, type ConfirmChoice } from '../../lib/agent/allow';
import { otherOwner, ownTabs, watchChatRun, type ChatLane } from '../chat-lane-tabs';
import { LaneScopeSync } from '../../lib/bridge/lane-tabs';
import { runLock } from '../../lib/agent/runlock';
import { describeCall } from '../../lib/agent/tools';
import type { SnapshotMemo } from '../../lib/browser/delta';
import { aliasFor, TabScope } from '../../lib/browser/tabscope';
import type { UserActionReason, UserActionResult } from '../../lib/agent/tools';
import { chatClientId } from '../../lib/chat-session';
import { diagnoseChatRun, diagRunOfTrace, startTrace, tracePlanFailed, traceCall, traceOffered, traceResult, wantsChatDiagnosis, withDiagnosisUsage, type RunTrace } from '../../lib/chat-diagnose';
import { RunGuidance, type GuidanceMode, type SubmitResult } from '../../lib/agent/guidance';
import { answerModelOf, dividerFor, withoutThinking } from './chatModel';
import { getToolDefs } from '../../lib/agent/tool-defs';
import { recordMask } from '../../lib/delegate/mask';
import { extensionVersion } from './StuckReport';
import type { StuckState } from './ChatStuckReport';
import { forgetCaptures } from '../../lib/files/captures';
import type { FolderSource } from '../../lib/files/store';
import { laneFolderRights } from '../../lib/files/rights';
import { createClient, type ChatMessage } from '../../lib/providers';
import { thinkingOf } from '../../lib/providers/thinking';
import { appendUsageRecord, rateUsageRecord, upsertUsageRecord, type RunRecord } from '../../lib/usage/store';
import { servedNote, syncServedModel } from '../../lib/providers/served';
import { t } from '../../lib/i18n';
import { ChatSessionDeletedError, deleteChatSession, listChatSessions, loadChatSession, saveChatSession, truncateChatAtUserItem, type ChatSessionMeta } from '../../lib/chats/store';
import { getVaultStatus, loadVaultEntries } from '../../lib/vault/store';
import { loadIdentityHints } from '../../lib/identity/store';
import { identityAsker, vaultUnlocker, type IdentityPending, type UnlockPending } from '../identity-ask';
import { activeProvider, loadSettings, rawRequestSites, type Settings } from '../../lib/settings';
import type { TargetTab } from '../hooks';
import type { UIItem } from './chatItems';
import type { ChatSnapshot, RestoredChat } from './chatStore';
import { useSavedChat } from './useSavedChat';

let uid = 1;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The chat stopped because a session was given the tab it works in. */
const tookTab = (lane: string, tab: string) => t(`${lane}이(가) ${tab} 탭을 가져가서 멈췄습니다.`, `${lane} took ${tab}, so the chat stopped.`);
/** The chat stopped because the user took the tab it works in out of its tabs. */
const leftChat = (tab: string) => t(`${tab} 탭이 채팅의 탭에서 빠져서 멈췄습니다.`, `${tab} left the chat's tabs, so the chat stopped.`);
/**
 * The chat runs in its own lane (`lane`; workspaces §3.1): `target` is that lane's tabs. The chat
 * never reads or acts on another lane's tab, and a tab it loses while it runs leaves the run (see
 * chat-lane-tabs). While it runs no MCP session may take its tabs; when idle, only the first may.
 */
export function useChat(settings: Settings | null, target: TargetTab, folders: FolderSource[], lane: ChatLane) {
  const [items, setItemsState] = useState<UIItem[]>([]);
  // What the file tools read at every call, not as they were when the run started.
  const latestFiles = useRef({ folders, sessionScreen: !!settings?.sessionScreen });
  latestFiles.current = { folders, sessionScreen: !!settings?.sessionScreen };
  const itemsRef = useRef<UIItem[]>([]);
  const setItems = (next: UIItem[] | ((prev: UIItem[]) => UIItem[])) => {
    const resolved = typeof next === 'function' ? next(itemsRef.current) : next;
    itemsRef.current = resolved;
    setItemsState(resolved);
  };
  const [sessions, setSessions] = useState<ChatSessionMeta[]>([]);
  const sessionId = useRef<string | null>(null);
  const sessionCreatedAt = useRef<number>(0);
  /** Bumped on reset/openSession to ignore stale async saves or loads. */
  const chatGen = useRef(0);
  const [pending, setPending] = useState<{ what: string; kind: AskKind; offerRule?: boolean; answer: (c: ConfirmChoice) => void } | null>(null);
  const [identityPending, setIdentityPending] = useState<IdentityPending | null>(null);
  const [captchaPending, setCaptchaPending] = useState<CaptchaPending | null>(null);
  const [unlockPending, setUnlockPending] = useState<UnlockPending | null>(null);
  const [pauseRequested, setPauseRequestedState] = useState(false);
  const pauseRequestedRef = useRef(false);
  const setPauseRequested = (v: boolean) => {
    pauseRequestedRef.current = v;
    setPauseRequestedState(v);
  };
  const [paused, setPaused] = useState<{
    source: 'user' | 'tool';
    reason?: UserActionReason;
    choices?: readonly string[];
    message?: string;
    resume: (note?: string) => void;
    stop: () => void;
  } | null>(null);
  /** The running request's instruction channel (session-screen §4.1); only while a run goes and the session screen is on. */
  const guidanceRef = useRef<RunGuidance | null>(null);
  /** The guidance entry of each instruction item, so a state change finds its item. */
  const guidanceItems = useRef(new Map<string, number>());
  /** The questions on screen now, for a change of the task to withdraw. */
  const asking = useRef<OpenAsks>({ pending: null, identityPending: null, unlockPending: null, captchaPending: null, paused: null });
  const [running, setRunningState] = useState(false);
  const runningRef = useRef(false);
  const setRunning = (v: boolean) => {
    runningRef.current = v;
    // At once, not after a render: from here no session may take the chat's tabs (§3.1).
    lane.store.setActivity(lane.id, v ? 'running' : 'idle');
    setRunningState(v);
  };
  const [thinking, setThinking] = useState(false);
  /** The stuck report under the last answer: asked once after a run that did not finish, gone with the next request. */
  const [stuck, setStuck] = useState<StuckState | undefined>();
  const stuckAbort = useRef<AbortController | null>(null);
  const dropStuck = () => {
    stuckAbort.current?.abort();
    stuckAbort.current = null;
    setStuck(undefined);
  };
  // Held for the chat's own workspace (its lane): another chat or an MCP session at work elsewhere does not lock this one (workspaces §5.1).
  const [locked, setLocked] = useState(runLock.busyFor(lane.id));
  useEffect(() => {
    setLocked(runLock.busyFor(lane.id));
    return runLock.subscribe(() => setLocked(runLock.busyFor(lane.id)));
  }, [lane.id]);
  /** The lock of this chat's workspace while a run holds it. */
  const releaseLock = useRef<(() => void) | undefined>(undefined);
  // What the lane shows while the chat runs: paused, or waiting for the user's answer.
  const waitingForUser = !!(pending || identityPending || captchaPending || unlockPending);
  asking.current = { pending, identityPending, unlockPending, captchaPending, paused };
  useEffect(() => {
    if (runningRef.current) lane.store.setActivity(lane.id, paused ? 'paused' : waitingForUser ? 'waiting' : 'running');
  }, [lane, running, paused, waitingForUser]);
  useEffect(() => {
    listChatSessions()
      .then(setSessions)
      .catch(() => {});
  }, []);
  const history = useRef<ChatMessage[]>([]);
  /** "Allow this session" belongs to the chat on screen: a new or reopened chat asks again. */
  const allowance = useRef(newSessionAllowance());
  const memo = useRef<SnapshotMemo>({});
  /** This chat, for counts kept per conversation (resend_request's cap): a new or reopened chat gets a new one, an edited message does not. */
  const conversation = useRef<object>({});
  const abort = useRef<AbortController | null>(null);
  /** The tab the agent last worked in, so the next request continues there. */
  const lastTabId = useRef<number | null>(null);
  /** T1, T2… for this chat's tabs. */
  const aliases = useRef(new Map<number, number>());
  /** Tabs opened by the AI or a page in this chat (allowed for close_tab across turns). */
  const closableTabs = useRef(new Set<number>());
  /** lastTabId as state, for the header (it changes when the AI switches tabs mid-run). */
  const [currentTab, setCurrentTab] = useState<number | null>(null);

  const push = (item: DistributiveOmit<UIItem, 'id'>) => {
    const id = uid++;
    setItems((xs) => [...xs, { ...item, id } as UIItem]);
    return id;
  };
  const patch = (id: number, p: Partial<UIItem>) => setItems((xs) => xs.map((x) => (x.id === id ? ({ ...x, ...p } as UIItem) : x)));

  /** Values typed into password-like fields in this chat, masked in its exports. In memory only. */
  const secrets = useRef(new Set<string>());
  /** While a request runs: the history's length when it started (a restored chat tells from it what was cut off). */
  const runFrom = useRef<number | null>(null);
  /** The user was told this chat cannot be kept; once per chat is enough. */
  const unsavedWarned = useRef(false);
  /** The user was told saving to persistent local chat history failed; once per chat. */
  const persistWarned = useRef(false);
  /** Original attachments per user UIItem id (in memory, so retry/edit can resend them). */
  const attachmentsByItemId = useRef(new Map<number, Attachment[]>());

  const snapshot = (): ChatSnapshot => ({
    items,
    history: history.current,
    lastTabId: lastTabId.current,
    aliases: [...aliases.current],
    scope: { ids: target.scopeIds, by: target.scopeBy },
    secrets: [...secrets.current],
    ...(runFrom.current != null ? { runFrom: runFrom.current } : {}),
    ...(sessionId.current ? { sessionId: sessionId.current } : {}),
    ...(sessionCreatedAt.current ? { sessionCreatedAt: sessionCreatedAt.current } : {}),
  });

  const restore = (chat: RestoredChat) => {
    history.current = chat.history;
    lastTabId.current = chat.lastTabId;
    setCurrentTab(chat.lastTabId);
    aliases.current = new Map(chat.aliases);
    secrets.current = new Set(chat.secrets);
    sessionId.current = chat.sessionId ?? null;
    sessionCreatedAt.current = chat.sessionCreatedAt ?? 0;
    uid = Math.max(uid, ...chat.items.map((x) => x.id + 1));
    setItems(chat.items);
    // A tab picked as the panel opened (?tabId=) wins over the saved ones, even one closed since.
    // loadChat has left out the saved tabs closed since: those are not claimed.
    if (lane.pinned == null && !target.currentIds().length && chat.scope.ids.length) target.setScope(chat.scope.ids, chat.scope.by);
  };

  const onUnsaved = (reason: string) => {
    if (unsavedWarned.current) return;
    unsavedWarned.current = true;
    push({ kind: 'info', text: t(`⚠ 이 대화는 저장하지 못했습니다(${reason}). 패널을 닫으면 사라집니다.`, `⚠ This chat could not be kept (${reason}). It is lost when the panel closes.`) });
  };

  /** The saved chat is back (or there was none); sending waits for it. */
  const ready = useSavedChat({ snapshot, restore, onUnsaved }, [items, running, currentTab, target.scopeIds.join(','), target.scopeBy], lane.view);

  const reset = () => {
    dropStuck();
    guidanceItems.current = new Map();
    chatGen.current += 1;
    abort.current?.abort();
    runFrom.current = null;
    unsavedWarned.current = false;
    persistWarned.current = false;
    sessionId.current = null;
    sessionCreatedAt.current = 0;
    history.current = [];
    memo.current = {};
    conversation.current = {};
    lastTabId.current = null;
    setCurrentTab(null);
    aliases.current = new Map();
    closableTabs.current = new Set();
    secrets.current = new Set();
    forgetCaptures(chatClientId(lane.view));
    attachmentsByItemId.current = new Map();
    allowance.current = newSessionAllowance();
    // A tab the chat took by itself is let go; tabs the user picked stay picked.
    if (target.scopeBy === 'chat') target.setScope([], 'chat');
    // A new chat waits for no tab, even if the last one lost its tab while working.
    lane.store.stopAwaitingTab(lane.id);
    setItems([]);
  };

  const openSession = async (id: string) => {
    if (runningRef.current || !ready) return;
    const gen = ++chatGen.current;
    const loaded = await loadChatSession(id).catch(() => null);
    if (!loaded || chatGen.current !== gen || runningRef.current) return;
    dropStuck();
    guidanceItems.current = new Map();
    runFrom.current = null;
    unsavedWarned.current = false;
    persistWarned.current = false;
    sessionId.current = loaded.id;
    sessionCreatedAt.current = loaded.createdAt;
    history.current = loaded.history;
    // Start fresh with page snapshot & tab selection on continue.
    memo.current = {};
    conversation.current = {};
    lastTabId.current = null;
    setCurrentTab(null);
    aliases.current = new Map();
    closableTabs.current = new Set();
    secrets.current = new Set();
    forgetCaptures(chatClientId(lane.view));
    attachmentsByItemId.current = new Map();
    allowance.current = newSessionAllowance();
    if (target.scopeBy === 'chat') target.setScope([], 'chat');
    lane.store.stopAwaitingTab(lane.id);
    uid = Math.max(uid, ...loaded.items.map((x) => x.id + 1));
    setItems(loaded.items);
  };

  const removeSession = async (id: string) => {
    try {
      const next = await deleteChatSession(id);
      setSessions(next);
      if (sessionId.current === id) {
        chatGen.current += 1;
        sessionId.current = null;
        sessionCreatedAt.current = 0;
      }
    } catch {
      /* ignore storage errors */
    }
  };

  const persistCurrent = (modelLabel?: string, gen = chatGen.current) => {
    if (!itemsRef.current.some((it) => it.kind === 'user')) return;
    const savedId = sessionId.current;
    saveChatSession({
      id: savedId ?? undefined,
      createdAt: sessionCreatedAt.current || undefined,
      model: modelLabel,
      items: itemsRef.current,
      history: history.current,
      secrets: secrets.current,
    })
      .then((saved) => {
        if (chatGen.current === gen) {
          sessionId.current = saved.id;
          sessionCreatedAt.current = saved.createdAt;
        }
        return listChatSessions();
      })
      .then(setSessions)
      .catch((e) => {
        if (e instanceof ChatSessionDeletedError) {
          if (chatGen.current === gen && sessionId.current === savedId) {
            sessionId.current = null;
            sessionCreatedAt.current = 0;
          }
          listChatSessions().then(setSessions).catch(() => {});
          return;
        }
        if (chatGen.current !== gen || persistWarned.current) return;
        persistWarned.current = true;
        const reason = (e as Error)?.message || t('저장소 오류', 'storage error');
        push({
          kind: 'info',
          text: t(
            `⚠ 이 대화를 기록에 저장하지 못했습니다(${reason}).`,
            `⚠ Could not save this chat to history (${reason}).`,
          ),
        });
      });
  };

  const alias = (id: number) => aliasFor(aliases.current, id);

  const stop = () => {
    setPauseRequested(false);
    abort.current?.abort();
  };

  const pause = () => {
    if (runningRef.current && !paused) setPauseRequested(true);
  };

  const send = async (text: string, attachments: Attachment[], editFromItemId?: number, onAccepted?: () => void) => {
    // Before the saved chat is back, a request would start from an empty history and the wrong tab.
    if (!settings || running || !ready) return;
    if (runLock.busyFor(lane.id)) {
      // Chats of other workspaces no longer hold this chat's lock: only a run of the whole panel (Automation and the like) does.
      push({ kind: 'error', text: t('자동화 탭에서 테스트가 실행 중입니다. 끝난 뒤 보내세요.', 'A test run is in progress in the Automation tab. Send again when it has finished.') });
      return;
    }
    const saved = activeProvider(settings);
    if (!saved) {
      push({ kind: 'error', text: t('설정 탭에서 먼저 모델을 연결하세요.', 'Connect a model in the Settings tab first.') });
      return;
    }
    // The chat keeps working in its own tabs whichever tab the user looks at. With none picked,
    // it takes the tab being viewed now and keeps it until New chat.
    const { store, id: laneId } = lane;
    const now = target.currentIds();
    // A tab owned by another lane is not the chat's to use.
    let ids = now.filter((id) => otherOwner(store, laneId, id) === undefined);
    if (!ids.length) {
      const viewed = target.viewing?.id;
      if (viewed == null) {
        push({ kind: 'error', text: t('대상 탭을 찾을 수 없습니다.', 'The target tab could not be found.') });
        return;
      }
      if (target.setScope([viewed], 'chat').length) {
        const owner = otherOwner(store, laneId, viewed) ?? t('다른 세션', 'Another session');
        push({ kind: 'error', text: t(`이 탭은 ${owner}이(가) 쓰고 있습니다. 다른 탭을 보거나 고른 뒤 보내세요.`, `${owner} works in this tab. View or pick another tab, then send again.`) });
        return;
      }
      ids = [viewed];
    }
    onAccepted?.();
    // The chat used the user's picks: a lone MCP session follows only picks made after this.
    target.takePicks();
    // Truncate only when sending an edit (never when opening the editor, so Cancel keeps everything).
    if (editFromItemId != null) {
      rewindToUserItem(editFromItemId);
    }
    const startId = lastTabId.current != null && ids.includes(lastTabId.current) ? lastTabId.current : ids[0];
    const start = target.scope.find((x) => x.id === startId) ?? (target.viewing?.id === startId ? target.viewing : undefined);
    if (lastTabId.current != null && lastTabId.current !== startId) {
      push({ kind: 'info', text: `${t('대상 탭이 바뀌었습니다', 'Target tab changed')}: ${start?.title || start?.url || alias(startId)}` });
    }
    lastTabId.current = startId;
    setCurrentTab(startId);
    const sendGen = chatGen.current;
    // The model changed since the chat's last answer: a divider marks the spot, and the new model gets the conversation without the old one's thinking (§7).
    const sessionScreen = !!settings.sessionScreen;
    const answerModel = sessionScreen ? answerModelOf(saved) : undefined;
    const changedTo = answerModel ? dividerFor(itemsRef.current, answerModel) : null;
    if (changedTo) {
      push({ kind: 'divider', model: changedTo });
      history.current = withoutThinking(history.current);
    }
    const historyIndex = history.current.length;
    const userItemId = push({ kind: 'user', text, attachments: attachments.map((a) => a.name), ...(attachments.some((a) => a.image) ? { photoCount: attachments.filter((a) => a.image).length } : {}), url: start?.url, tab: alias(startId), historyIndex });
    if (attachments.length) attachmentsByItemId.current.set(userItemId, attachments);
    dropStuck();
    setRunning(true);
    // Taken in the same step as the check above: nothing awaited in between.
    releaseLock.current = runLock.tryTake(lane.id);
    runFrom.current = historyIndex;
    // Instructions sent during this run (§4.1); the run takes them up between actions.
    const guidance = sessionScreen
      ? new RunGuidance(crypto.randomUUID(), {
          onEntry: (entry) => {
            if (chatGen.current !== sendGen) return;
            const known = guidanceItems.current.get(entry.id);
            if (known != null) patch(known, { state: entry.state });
            else guidanceItems.current.set(entry.id, push({ kind: 'guidance', mode: entry.mode, text: entry.text, state: entry.state }));
          },
          // A change voids the approvals given so far ("allow this session"); new actions are asked about again.
          onApply: (applied) => {
            if (applied.change) allowance.current.clicksAllowed = false;
          },
        })
      : undefined;
    guidanceRef.current = guidance ?? null;
    const ctrl = new AbortController();
    abort.current = ctrl;
    // The slow-tab card's 중지 finds the run through its lane.
    const unregisterStop = laneStops.register(laneId, () => ctrl.abort());
    // From the moment the run holds the lock: a tab the user drags into a session's group leaves
    // the run; losing the one it works in stops it (§4).
    const watch = watchChatRun(store, laneId, (tab, to) => {
      if (chatGen.current !== sendGen) return;
      push({ kind: 'info', text: to ? tookTab(to, tab) : leftChat(tab) });
      ctrl.abort();
    });
    setPauseRequested(false);
    const waitForResume = (source: 'user' | 'tool', reason?: UserActionReason, message?: string, choices?: readonly string[]) => {
      if (ctrl.signal.aborted) return Promise.resolve<UserActionResult>({ resumed: false });
      return new Promise<UserActionResult>((resolve) => {
        setPauseRequested(false);
        setThinking(false);
        const finish = (res: UserActionResult) => {
          setPaused(null);
          ctrl.signal.removeEventListener('abort', onAbort);
          resolve(res);
        };
        const onAbort = () => finish({ resumed: false });
        ctrl.signal.addEventListener('abort', onAbort);
        setPaused({
          source,
          reason,
          choices,
          message,
          resume: (note) => finish({ resumed: true, note }),
          stop: () => {
            ctrl.abort();
            finish({ resumed: false });
          },
        });
      });
    };
    const waitIfPaused = async (): Promise<UserActionResult | null> => {
      if (!pauseRequestedRef.current) return null;
      return waitForResume('user');
    };
    // Before the run starts, any way out (a stale send, a lost tab, a failed read) lets go of what it took.
    const abandonRun = () => {
      unregisterStop();
      watch.dispose();
      releaseLock.current?.();
      releaseLock.current = undefined;
      setRunning(false);
      if (abort.current === ctrl) abort.current = null;
    };
    const orAbandon = async <T,>(pending: Promise<T>): Promise<T> => {
      try {
        return await pending;
      } catch (err) {
        abandonRun();
        throw err;
      }
    };
    // A local server answers with the model loaded in its own app; use that one, and say so.
    const served = await orAbandon(syncServedModel(saved));
    const provider = served.provider;
    if (chatGen.current !== sendGen) {
      abandonRun();
      return;
    }
    if (served.switched) push({ kind: 'info', text: servedNote(provider.name, served.switched.from, served.switched.to) });
    const vaultForTurn = async () => {
      const entries = (await loadVaultEntries().catch(() => null)) ?? undefined;
      return { vault: entries, vaultLocked: !entries && (await getVaultStatus().catch(() => 'empty')) === 'locked' };
    };
    const vault = (await loadVaultEntries().catch(() => null)) ?? undefined;
    // Locked, not absent: the AI may still log in with what is saved, once the user opens the vault in the chat.
    const vaultLocked = !vault && (await getVaultStatus().catch(() => 'empty')) === 'locked';
    // Labels and sites only: the profile values never enter the run's context.
    const identity = await orAbandon(loadIdentityHints());
    // Read again after those waits: a tab the chat lost meanwhile is not the chat's to use.
    const runIds = ownTabs(store, laneId, ids);
    if (!runIds.includes(startId)) {
      const to = otherOwner(store, laneId, startId);
      if (chatGen.current === sendGen) push({ kind: 'info', text: to ? tookTab(to, alias(startId)) : leftChat(alias(startId)) });
      runFrom.current = null;
      abandonRun();
      return;
    }
    // The run's tabs and the chat's lane kept in step: what the run gains is claimed, what it closes is let go of.
    const sync = new LaneScopeSync(store, laneId, runIds);
    const scope: TabScope = new TabScope(runIds, startId, aliases.current, {
      signal: ctrl.signal,
      closable: closableTabs.current,
      // A tab the AI opened joins the chat's lane (and shows up in the panel). One another lane
      // took meanwhile is refused: it leaves the run again (that change reports itself).
      onChange: (_next, cur) => {
        if (chatGen.current !== sendGen) return;
        if (sync.apply(scope)) return;
        lastTabId.current = cur;
        setCurrentTab(cur);
      },
      onTabReplaced: (oldId, newId) => void store.tabReplaced(oldId, newId),
    });
    /** Shows the confirm bar and waits for the user's answer; stopping the run denies. */
    const ask = (what: string, kind: AskKind, _host?: string, offer?: AskOffer) =>
      new Promise<ConfirmChoice>((resolve) => {
        // Stopped while the allowed sites were read: an abort listener added now would never fire.
        if (ctrl.signal.aborted) return resolve('deny');
        const done = (c: ConfirmChoice) => {
          setPending(null);
          ctrl.signal.removeEventListener('abort', onAbort);
          resolve(c);
        };
        const onAbort = () => done('deny');
        ctrl.signal.addEventListener('abort', onAbort);
        setPending({ what, kind, offerRule: !!offer?.rule, answer: done });
      });
    const worker = connectionWorker(provider, isLocalUrl);
    const activity = new ActivityReporter('chat', worker.who, worker.brand, () => ctrl.abort());
    // The user's CAPTCHA answer: hidden for this request only, never in the chat's snapshot, gone when it ends.
    const turnSecrets = new Set<string>();
    // Read again before each model call and each action: the user may change settings or open or lock the vault mid-run.
    const { ctx, refresh } = liveChatToolContext(
      {
        provider,
        browser: scope.browser(),
        tabs: scope,
        workspace: { lane: lane.id, name: lane.store.get(lane.id)?.name ?? lane.view },
        folderRights: laneFolderRights(lane.id, { enabled: () => latestFiles.current.sessionScreen, connected: () => latestFiles.current.folders }),
        signal: ctrl.signal,
        memo: memo.current,
        conversation: conversation.current,
        identity,
        savedInfoLocked: () => lane.store.savedInfoLocked(lane.id),
        confirmIdentity: identityAsker(ctrl.signal, setIdentityPending),
        // Waits until the user solves it or presses Skip (or Stop): the user is here, in the panel.
        captchaNotice: captchaAsker(setCaptchaPending),
        unlockVault: vaultUnlocker(ctrl.signal, setUnlockPending),
        activeSecrets: secrets.current,
        turnSecrets,
        clientId: chatClientId(lane.view),
        requestUserAction: (reason, message, choices) => waitForResume('tool', reason, message, choices),
        ask,
        allowance: allowance.current,
        activity,
      },
      { settings, vault, vaultLocked },
      { settings: loadSettings, vault: vaultForTurn },
    );

    // What the run did, for the stuck report: the record's own facts, with typed values and secrets hidden.
    let trace: RunTrace = startTrace(getToolDefs(ctx).map((d) => d.name));
    const traceSteps = new Map<string, number>();
    const mask = recordMask(() => [...secrets.current, ...turnSecrets]);
    const answers: string[] = [];
    const client = createClient(provider);

    // The user's own images are reference material and must survive screenshot pruning.
    const keepImages = attachments.some((a) => !!a.image) || undefined;
    const turn = async (request: string): Promise<ChatMessage> => {
      // A step of a long request starts wherever the previous step left off (tab and page).
      // The scope, not ctx: a tab switch updates the context of the model call it happened in.
      const browser = scope.browser();
      const tabUrl = (await chrome.tabs.get(browser.tabId).catch(() => null))?.url ?? start?.url;
      // The latest saved settings, as the tool rules read them: the user may have changed them since the run began.
      const now = await loadSettings().catch(() => settings);
      const { content, images } = await buildUserTurn({
        browser,
        tabs: scope,
        tabUrl,
        attachPage: now.autoAttachPage,
        vision: ctx.vision,
        attachments,
        text: request,
        memo: memo.current,
        // Read for each turn: the vault may have been opened in the chat, or have locked itself, since the run began.
        ...(await vaultForTurn()),
        activeSecrets: secrets.current,
        turnSecrets,
        seenSecrets: ctx.seenSecrets,
        detail: now.pageDetail,
        rawSites: rawRequestSites(now),
      });
      return { role: 'user', content, images: images.length ? images : undefined, keepImages };
    };

    const toolItems = new Map<string, number>();
    let planId = 0;
    let planSteps: { text: string; status: StepStatus; note?: string }[] = [];
    let warnedFull = false;
    let lastLlmMs = 0;
    let llmTotal = 0;
    let toolTotal = 0;
    let llmCalls = 0;
    let toolCallsCount = 0;
    let lastAssistantId = 0;
    let promptTokensTotal = 0;
    let outputTokensTotal = 0;
    let measuredOutputTokens = 0;
    let measuredEvalMs = 0;
    let outputEstimated = false;
    let firstTtftMs: number | undefined;
    let evalMsTotal = 0;
    let streamId = 0;
    let streamText = '';
    let streamReasoning = '';
    let streamTimer: ReturnType<typeof setTimeout> | undefined;
    const showReasoning = settings.showReasoning !== false;
    const showSpeed = settings.showSpeed !== false;
    const flushStream = () => {
      clearTimeout(streamTimer);
      streamTimer = undefined;
      if (!streamText && !(showReasoning && streamReasoning)) return;
      if (streamId) {
        patch(streamId, { text: streamText, reasoning: streamReasoning || undefined });
      } else {
        streamId = push({ kind: 'assistant', text: streamText, reasoning: streamReasoning || undefined, streaming: true, ...(answerModel ? { model: answerModel } : {}) });
      }
    };
    const clearStream = (removeItem: boolean) => {
      clearTimeout(streamTimer);
      streamTimer = undefined;
      if (removeItem && streamId) {
        const dropId = streamId;
        setItems((xs) => xs.filter((x) => x.id !== dropId));
      }
      streamId = 0;
      streamText = '';
      streamReasoning = '';
    };
    const t0 = Date.now();
    const onEvent = (e: AgentEvent) => {
      if (chatGen.current !== sendGen) {
        if (e.type === 'done') {
          clearStream(false);
          setThinking(false);
        }
        return;
      }
      switch (e.type) {
        case 'thinking':
          clearStream(true);
          setThinking(true);
          break;
        case 'delta': {
          if (e.text) streamText += e.text;
          if (e.reasoning) streamReasoning += e.reasoning;
          if (!streamText && !(showReasoning && streamReasoning)) break;
          setThinking(false);
          if (streamTimer === undefined) streamTimer = setTimeout(flushStream, 50);
          break;
        }
        case 'assistant': {
          clearTimeout(streamTimer);
          streamTimer = undefined;
          setThinking(false);
          lastLlmMs = e.ms;
          llmTotal += e.ms;
          llmCalls += 1;
          if (e.content) answers.push(e.content);
          if (e.promptTokens != null) promptTokensTotal += e.promptTokens;
          const genMs = e.evalMs ?? (e.ttftMs != null ? Math.max(1, e.ms - e.ttftMs) : undefined);
          if (e.outputTokens != null) {
            outputTokensTotal += e.outputTokens;
            if (genMs != null && genMs > 0) {
              measuredOutputTokens += e.outputTokens;
              measuredEvalMs += genMs;
            }
          } else {
            const chars = e.content.length + (e.reasoning?.length ?? 0) + (e.toolCalls.length ? JSON.stringify(e.toolCalls).length : 0);
            if (chars > 0) {
              outputTokensTotal += Math.max(1, Math.round(chars / 4));
              outputEstimated = true;
            }
          }
          if (e.ttftMs != null && firstTtftMs == null) firstTtftMs = e.ttftMs;
          if (genMs != null && genMs > 0) evalMsTotal += genMs;
          // A step's closing reply is its note, shown in the plan.
          const hide = e.step != null && !e.toolCalls.length;
          const show = !hide && (e.content || (!e.toolCalls.length && e.reasoning));
          if (show) {
            const finalText = e.content || t('(빈 응답)', '(empty reply)');
            if (streamId) {
              patch(streamId, { text: finalText, reasoning: e.reasoning, streaming: undefined });
              lastAssistantId = streamId;
              streamId = 0;
            } else {
              lastAssistantId = push({ kind: 'assistant', text: finalText, reasoning: e.reasoning, ...(answerModel ? { model: answerModel } : {}) });
            }
          } else if (streamId) {
            const dropId = streamId;
            setItems((xs) => xs.filter((x) => x.id !== dropId));
            streamId = 0;
          }
          streamText = '';
          streamReasoning = '';
          break;
        }
        case 'plan':
          clearStream(true);
          setThinking(false);
          llmTotal += e.ms;
          llmCalls += 1;
          if (e.steps.length) {
            planSteps = e.steps.map((s) => ({ text: s, status: 'pending' }));
            planId = push({ kind: 'plan', steps: planSteps });
          }
          break;
        case 'step':
          planSteps = planSteps.map((s, i) => (i === e.index ? { ...s, status: e.status, note: e.note } : s));
          if (e.status === 'failed') trace = tracePlanFailed(trace);
          patch(planId, { steps: planSteps });
          if (e.status === 'running') push({ kind: 'info', text: `▶ ${e.index + 1}/${planSteps.length} ${planSteps[e.index].text}` });
          break;
        case 'context-full':
          if (warnedFull) break;
          warnedFull = true;
          push({
            kind: 'info',
            text: t(
              `⚠ 컨텍스트가 거의 가득 찼습니다 (${e.used}/${e.limit} 토큰). 앞부분이 잘려 AI가 지시를 잊을 수 있어요. 설정에서 컨텍스트 길이(num_ctx)를 늘리거나 "새 대화"를 시작하세요.`,
              `⚠ The context is almost full (${e.used}/${e.limit} tokens). The beginning gets cut off and the AI may forget instructions. Raise the context length (num_ctx) in Settings or start a new chat.`,
            ),
          });
          break;
        case 'tools-changed':
          trace = traceOffered(trace, e.added);
          break;
        case 'tool-start': {
          const traced = traceCall(trace, e.call.name, mask.args(e.call.name === 'write_file' ? { path: e.call.arguments.path } : e.call.arguments));
          trace = traced.trace;
          traceSteps.set(e.call.id, traced.n);
          toolCallsCount += 1;
          toolItems.set(e.call.id, push({ kind: 'tool', label: describeCall(e.call.name, e.call.arguments), status: 'running', llmMs: lastLlmMs }));
          lastLlmMs = 0;
          break;
        }
        case 'tool-end': {
          const traced = traceSteps.get(e.call.id);
          // A question the user's change of the task withdrew is not a failed call: the stuck report must not count it.
          if (traced) trace = traceResult(trace, traced, !e.output.error || !!e.output.voided, e.output.error && !e.output.voided ? mask.text(e.output.text) : undefined);
          const id = toolItems.get(e.call.id);
          toolTotal += e.output.ms ?? 0;
          for (const v of outputSecrets(e.output)) secrets.current.add(v);
          const recorded = recordedSteps(e.output);
          if (id) patch(id, { status: e.output.error ? 'error' : 'ok', detail: e.output.text, ms: e.output.ms, step: recorded.length === 1 && !e.output.steps ? recorded[0] : undefined, steps: e.output.steps?.length ? e.output.steps : undefined, sources: e.output.sources, ...(e.output.label ? { label: e.output.label } : {}) });
          if (e.output.table) push({ kind: 'table', ...e.output.table });
          break;
        }
        case 'done': {
          // The run is over: an instruction it did not take up is dropped, not sent to a new run.
          guidance?.end();
          clearStream(true);
          setThinking(false);
          const total = Date.now() - t0;
          const tps =
            measuredOutputTokens > 0 && measuredEvalMs > 0
              ? measuredOutputTokens / (measuredEvalMs / 1000)
              : outputEstimated && outputTokensTotal > 0 && evalMsTotal > 0
                ? outputTokensTotal / (evalMsTotal / 1000)
                : undefined;
          const runId = crypto.randomUUID();
          // The answer's own statistics stay with the chat, for its usage line (session-screen §5.2).
          const stats = sessionScreen && (promptTokensTotal > 0 || outputTokensTotal > 0) ? { promptTokens: promptTokensTotal, outputTokens: outputTokensTotal, ...(outputEstimated ? { estimated: true } : {}), ...(tps != null ? { tokPerSec: tps } : {}) } : undefined;
          if (lastAssistantId) patch(lastAssistantId, { runId, ...(stats ? { stats } : {}) });
          // One record per run, source 'chat'; a stuck-diagnosis question below adds its cost to this same record.
          const usageRecord: RunRecord = {
            id: runId,
            at: Date.now(),
            source: 'chat',
            providerKind: provider.kind,
            model: provider.model || provider.name || 'unknown',
            thinking: thinkingOf(provider) ?? 'default',
            llmCalls,
            toolCalls: toolCallsCount,
            promptTokens: promptTokensTotal,
            outputTokens: outputTokensTotal,
            ...(outputEstimated ? { estimatedOutput: true } : {}),
            totalMs: total,
            ...(firstTtftMs != null ? { ttftMs: firstTtftMs } : {}),
            ...(tps != null ? { tokPerSec: tps } : {}),
            reason: e.reason,
          };
          if (llmCalls > 0 || toolCallsCount > 0 || e.reason === 'error') appendUsageRecord(usageRecord).catch(() => {});
          const hasSpeedStats = showSpeed && (promptTokensTotal > 0 || outputTokensTotal > 0 || firstTtftMs != null);
          if (llmCalls > 1 || toolTotal > 0 || (llmCalls >= 1 && hasSpeedStats)) {
            const parts = [
              `⏱ ${(total / 1000).toFixed(1)}s`,
              t(`모델 ${llmCalls}회 ${(llmTotal / 1000).toFixed(1)}s`, `model ${llmCalls}× ${(llmTotal / 1000).toFixed(1)}s`),
            ];
            if (toolTotal > 0) parts.push(t(`브라우저 동작 ${(toolTotal / 1000).toFixed(1)}s`, `browser actions ${(toolTotal / 1000).toFixed(1)}s`));
            if (hasSpeedStats) {
              const approx = outputEstimated ? '≈' : '';
              if (promptTokensTotal > 0 && outputTokensTotal > 0) {
                parts.push(t(`토큰 ${promptTokensTotal.toLocaleString()}→${approx}${outputTokensTotal.toLocaleString()}`, `${promptTokensTotal.toLocaleString()}→${approx}${outputTokensTotal.toLocaleString()} tok`));
              } else if (outputTokensTotal > 0) {
                parts.push(t(`출력 ${approx}${outputTokensTotal.toLocaleString()} tok`, `out ${approx}${outputTokensTotal.toLocaleString()} tok`));
              } else if (promptTokensTotal > 0) {
                parts.push(t(`입력 ${promptTokensTotal.toLocaleString()} tok`, `in ${promptTokensTotal.toLocaleString()} tok`));
              }
              if (tps != null) {
                parts.push(`${measuredOutputTokens > 0 ? '' : approx}${tps.toFixed(1)} tok/s`);
              }
              if (firstTtftMs != null) {
                parts.push(t(`첫 토큰 ${(firstTtftMs / 1000).toFixed(2)}s`, `TTFT ${(firstTtftMs / 1000).toFixed(2)}s`));
              }
            }
            push({ kind: 'info', text: parts.join(' · ') });
          }
          if (e.reason === 'error') push({ kind: 'error', text: e.error ?? t('알 수 없는 오류', 'Unknown error') });
          if (e.reason === 'max-steps') push({ kind: 'info', text: t(`설정한 최대 단계(${settings.stepLimit})에 도달해 멈췄습니다. 계속하려면 "계속"이라고 보내세요.`, `Stopped after the ${settings.stepLimit}-step limit you set. Send "continue" to go on.`) });
          if (e.reason === 'repeating') push({ kind: 'info', text: t('AI가 같은 동작을 같은 결과로 계속 반복해서 멈췄습니다. 방법을 바꿔 다시 요청해 보세요.', 'Stopped: the AI kept doing the same thing with the same result. Try asking another way.') });
          if (e.reason === 'aborted') push({ kind: 'info', text: t('중단했습니다.', 'Stopped.') });
          if (e.reason === 'declined') push({ kind: 'info', text: t('거부하셔서 그 동작을 하지 않고 멈췄습니다.', 'You declined, so that action was not done and the run stopped.') });
          persistCurrent(`${provider.name} · ${provider.model}`, sendGen);
          // A run that did not finish is asked about once; the report button then sits under its last item.
          const diagRun = diagRunOfTrace(trace, e.reason);
          if (wantsChatDiagnosis(settings.diagnoseStuck, diagRun)) {
            const afterId = itemsRef.current.at(-1)?.id ?? 0;
            const asking = new AbortController();
            stuckAbort.current = asking;
            setStuck({ afterId });
            void diagnoseChatRun({
              run: diagRun,
              client,
              signal: asking.signal,
              version: extensionVersion(),
              connection: { kind: provider.kind, local: provider.kind === 'ollama' || isLocalUrl(provider.baseUrl), model: provider.model || provider.name },
              scrub: [text, ...answers],
              mask: mask.text,
              onUsage: (u) => void upsertUsageRecord(withDiagnosisUsage(usageRecord, u)).catch(() => {}),
            }).then(
              (report) => {
                if (asking.signal.aborted || chatGen.current !== sendGen) return;
                setStuck(report ? { afterId, report } : undefined);
              },
              (err) => {
                console.warn('[palinurus] the stuck report could not be made:', err instanceof Error ? err.name : typeof err);
                if (stuckAbort.current === asking) setStuck(undefined);
              },
            );
          }
          break;
        }
      }
    };
    // Exposed for debugging from DevTools / tests: the raw conversation sent to the model.
    (window as unknown as { __bpHistory: ChatMessage[] }).__bpHistory = history.current;
    watch.attach(scope, sync);
    try {
      await scope.begin();
      await runTask({
        text,
        turn,
        split: settings.splitTasks !== false,
        stream: settings.stream !== false,
        page: { url: start?.url, title: start?.title },
        client,
        contextLimit: provider.numCtx || (provider.kind === 'ollama' ? 16384 : undefined),
        ctx,
        history: history.current,
        maxSteps: settings.stepLimit,
        waitIfPaused,
        refresh,
        ...(guidance ? { guidance } : {}),
        signal: ctrl.signal,
        onEvent,
      });
    } finally {
      unregisterStop();
      tabHealth.clearLane(laneId);
      guidance?.end();
      if (guidanceRef.current === guidance) guidanceRef.current = null;
      const sameChat = chatGen.current === sendGen;
      clearStream(sameChat);
      setPauseRequested(false);
      setPaused(null);
      watch.dispose();
      scope.end();
      if (sameChat) {
        lastTabId.current = scope.current;
        setCurrentTab(scope.current);
        runFrom.current = null;
      }
      turnSecrets.clear();
      void activity.end();
      releaseLock.current?.();
      releaseLock.current = undefined;
      setRunning(false);
      setThinking(false);
      if (abort.current === ctrl) abort.current = null;
    }
  };

  const rewindToUserItem = (itemId: number): string | null => {
    if (runningRef.current) return null;
    const cut = truncateChatAtUserItem(itemsRef.current, history.current, itemId);
    if (!cut) return null;
    const keptIds = new Set(cut.items.map((it) => it.id));
    for (const k of [...attachmentsByItemId.current.keys()]) {
      if (!keptIds.has(k)) attachmentsByItemId.current.delete(k);
    }
    history.current = cut.history;
    memo.current = {};
    setItems(cut.items);
    return cut.text;
  };

  const retryItem = (itemId: number) => {
    if (!settings || runningRef.current || !ready || runLock.busyFor(lane.id)) return;
    if (!activeProvider(settings)) return;
    if (!target.scopeIds.length && !target.viewing?.id) return;
    const origAttachments = attachmentsByItemId.current.get(itemId) ?? [];
    const text = rewindToUserItem(itemId);
    if (text == null) return;
    const note = t('브라우저 상태는 되돌리지 않습니다. 현재 페이지에서 다시 실행합니다.', 'Browser state is not reverted; re-running on the current page.');
    const last = itemsRef.current.at(-1);
    if (!(last?.kind === 'info' && last.text === note)) push({ kind: 'info', text: note });
    void send(text, origAttachments);
  };

  /** Reads the user message (and its attachments) into the composer without truncating until sent. */
  const editItem = (itemId: number): { text: string; attachments: Attachment[] } | null => {
    if (runningRef.current) return null;
    const targetItem = itemsRef.current.find((it) => it.id === itemId && it.kind === 'user');
    if (!targetItem || targetItem.kind !== 'user') return null;
    return { text: targetItem.text, attachments: attachmentsByItemId.current.get(itemId) ?? [] };
  };

  const rateItem = (itemId: number, runId: string, rating: 'up' | 'down') => {
    const cur = itemsRef.current.find((x) => x.id === itemId);
    const next = cur && cur.kind === 'assistant' && cur.rating === rating ? undefined : rating;
    const updatedItems = itemsRef.current.map((x) => (x.id === itemId && x.kind === 'assistant' ? { ...x, rating: next } : x));
    itemsRef.current = updatedItems;
    setItems(updatedItems);
    rateUsageRecord(runId, next).catch(() => {});
    const existingMeta = sessions.find((s) => s.id === sessionId.current);
    if (existingMeta) persistCurrent(existingMeta.model, chatGen.current);
  };

  /**
   * An instruction for the run that is going (session-screen §4.1): "add" keeps the rest of the plan, "change" voids it and the
   * approvals asked or given so far. The run takes it up between actions; until it does, the item shows it as waiting.
   */
  const guide = (mode: GuidanceMode, text: string): SubmitResult => {
    const g = guidanceRef.current;
    if (!g || !runningRef.current) return { ok: false, reason: 'ended' };
    const res = g.submit(mode, text);
    if (res.ok && mode === 'change') {
      // The questions on screen are withdrawn at once; the user's "no" is not what ends them.
      if (withdrawAsks(asking.current)) g.markVoided();
    }
    return res;
  };

  /** The pictures sent with a user message, while the panel still holds them (they are not saved with the chat). */
  const photosOf = (itemId: number): { name: string; url: string }[] =>
    (attachmentsByItemId.current.get(itemId) ?? []).flatMap((a) => (a.image ? [{ name: a.name, url: a.image }] : []));

  return {
    guide,
    photosOf,
    items,
    sessions,
    currentSessionId: sessionId.current,
    running,
    thinking,
    locked,
    ready,
    send,
    stop,
    pause,
    pauseRequested,
    paused,
    reset,
    openSession,
    removeSession,
    retryItem,
    editItem,
    rateItem,
    pending,
    identityPending,
    captchaPending,
    unlockPending,
    alias,
    currentTab,
    secrets: secrets.current,
    stuck,
  };
}

export type ChatState = ReturnType<typeof useChat>;
