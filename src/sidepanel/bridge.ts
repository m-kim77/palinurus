import type { TerminalController } from './terminal';
import type { PersonalAnswer } from '../lib/agent/personal-tools';
import { endPersonalSessionMasks } from '../lib/agent/personal-masks';
import { useEffect, useRef, useState } from 'react';
import { ActivityReporter } from '../lib/activity/activity';
import { brandOf } from '../lib/activity/brand';
import { clientLabel, DEFAULT_PORT, type CallResult } from '../../mcp-bridge/src/protocol';
import { autoAllow, type PressedAction } from '../lib/autoallow/store';
import { allowingConfirm, allowingUpload, hostOfUrl, newSessionAllowance, type AskKind, type AskOffer, type RiskyOutcome, type SessionAllowance } from '../lib/agent/allow';
import { runLock } from '../lib/agent/runlock';
import { describeCall, executeTool, type ToolContext } from '../lib/agent/tools';
import { ownerOf, recordFailure, recordOutcome, recordsFor, runRecorded, type CallRecords } from './bridge-record';
import { MASK } from '../lib/agent/steps';
import { BridgeLink, type BridgeCall, type LinkStatus } from '../lib/bridge/link';
import { bridgeToolDefs, bridgeVault, IMAGE_TOOLS } from '../lib/bridge/tools';
import { callStamps } from '../lib/bridge/call-stamps';
import { proveBridgeCall } from '../lib/bridge/prove-call';
import { terminalSecrets } from '../lib/bridge/terminal-secrets';
import { REFUSED_SESSION_ID, verifyTerminalClaim, type VerifiedSession } from '../lib/bridge/terminal-binding';
import { confirmRiskyInForce, endedTerminalSessions, personalSessionIds } from '../lib/bridge/terminal-mode';
import { riskyAuditEvent } from '../lib/bridge/risky-audit';
import type { SnapshotMemo } from '../lib/browser/delta';
import { endClient, forgetClient } from '../lib/read/store';
import { MAX_AGENT_TABS } from '../lib/browser/agent-tabs';
import { TabScope } from '../lib/browser/tabscope';
import { uniqueNames, type FolderSource } from '../lib/files/store';
import { laneFolderRights, offeredFolderRights, subscribeLaneGrants } from '../lib/files/rights';
import { claimTerminalLane, grantProvenTerminalLane, setTerminalGrant } from '../lib/files/terminal-grants';
import { t } from '../lib/i18n';
import { rawRequestSites, readerChoice, sitePolicy, type Settings } from '../lib/settings';
import { VAULT_SESSION_KEY, VAULT_STORAGE_KEY } from '../lib/vault/store';
import type { IdentityHint } from '../lib/identity/profile';
import { loadIdentityHints } from '../lib/identity/store';
import { identityAsker, vaultUnlocker } from './identity-ask';
import type { AgentTabsController, TargetTab } from './hooks';
import { ANSWER_WAIT_MS, PANEL_CLOSED, waitingCards, waitForCard, attention, bridgeAsk, type BridgePending } from './bridge-ask';
import { captchaAsker } from './captcha-ask';
import { McpLanes, scopeOf, TOO_MANY_SESSIONS, type SessionLifecycle } from '../lib/bridge/mcp-lanes';
import { LaneScopeSync } from '../lib/bridge/lane-tabs';
import { BrowserController } from '../lib/browser/actions';
import { linkedAbort, tabTakenAway, TABLESS_TOOLS, watchLaneTabs } from './bridge-call-tabs';
import type { Lane, LaneId, PendingKind } from '../lib/lane';
import { laneReadClient, laneRunTabs, NO_TAB_UNPROVEN } from './bridge-lane';
import { staleHubToolError } from '../lib/bridge/stale-hub';
import { laneCard } from './bridge-pending';
import { laneStops } from './lane-stop';
import { freshCards, useCardQueue, type CardKind, type CardKinds } from './card-queue';
import type { PanelLanes } from './lanes';
import { DELEGATE_TOOL_NAMES, DIRECT_DELEGATE_TOOLS, isDirectCall, delegateAutoAllow, delegateLabels, delegateToolDefs, describeDelegateCall, runDelegateCall } from '../lib/bridge/delegate';
import { followTabHealth } from './tab-slow-ask';
import { followHiddenItems } from './hidden-items-ask';
import { hiddenItems } from '../lib/browser/hidden-items';
import { goToTab } from './captcha-ask';
import { listTabsOutput } from './bridge-list-tabs';
import { maskContextOf } from '../lib/mask/context';
import { tabHealth } from '../lib/browser/tab-health';
import { createPanelDelegates, delegatePanelState, type PanelDelegates } from './bridge-delegate';
import type { DelegateRecord } from '../lib/delegate';

/** How long an MCP client's indicators stay after its last call. */
const MCP_IDLE_MS = 8000;

export interface BridgeRecord {
  id: number;
  at: number;
  /** "Claude Code", "Codex", … */
  client: string;
  name: string;
  label: string;
  status: 'running' | 'ok' | 'error' | 'declined';
  ms?: number;
  detail?: string;
  /** T1, T2… of the tab it ran in. */
  tab?: string;
  images?: number;
  /** The lane of the MCP session that made the call; set only once the session's lane is confirmed. */
  lane?: LaneId;
  /** The terminal session (helper session_id) of a call confirmed to be its own. */
  sessionId?: string;
}

export type { BridgePending } from './bridge-ask';

/** The helper session ids of the CLI sessions this panel runs: calls claiming one of them are confirmed as that session's. */
function ownTerminalSessions(terminal: TerminalController | undefined): string[] {
  const ids = terminal?.sessions?.map((s) => s.session_id) ?? [];
  return terminal?.session && !ids.includes(terminal.session.session_id) ? [...ids, terminal.session.session_id] : ids;
}

/** What the panel keeps for one MCP session's lane (see useBridge's sessions). */
interface BridgeSession {
  memo: SnapshotMemo;
  current: number | null;
  secrets: Set<string>;
  allowance: SessionAllowance;
  closable: Set<number>;
}

const newBridgeSession = (): BridgeSession => ({ memo: {}, current: null, secrets: new Set(), allowance: newSessionAllowance(), closable: new Set() });

const MAX_RECORDS = 300;
let uid = 1;

/** The read tools' client id of an MCP lane (see ToolContext.clientId): it lasts as long as the lane does. */
const readClient = laneReadClient;

const SESSION_GONE = 'This MCP session’s connection to Palinurus changed during the call. Call the tool again.';

/** The result, with the reason the session started in a new tab when it did. */
const withNote = (text: string, note?: string) => (note ? `${text}\n\n${note}` : text);

const BUSY =
  'Palinurus is busy: an automation run is using the browser in the side panel. Wait until it has finished and call the tool again, or ask the user.';

/**
 * The workspace's lock for this call, waiting behind the calls already in the workspace: undefined with
 * the answer to give when the call must not run (the whole panel is held, or it was cancelled meanwhile).
 */
async function takeWorkspace(lane: LaneId, signal: AbortSignal): Promise<{ release: () => void } | { refused: CallResult }> {
  const release = await runLock.take(lane, signal);
  if (release === 'cancelled') return { refused: { text: 'Cancelled.', error: true } };
  return release ? { release } : { refused: { text: BUSY, error: true } };
}

/**
 * Connects the panel to the MCP bridge while Settings → MCP connection is on, and runs the calls
 * of Claude Code, Codex and other MCP clients with the chat's tools, each session in its own
 * lane's tabs (workspaces §3.1, §3.4), under the same site limit and with the same question before
 * risky clicks.
 */
export function useBridge(
  settings: Settings | null,
  target: TargetTab,
  folders: FolderSource[],
  lanes: PanelLanes,
  agentTabs?: AgentTabsController,
  terminal?: TerminalController,
  lifecycle?: SessionLifecycle,
) {
  const [status, setStatus] = useState<LinkStatus>({ state: 'off' });
  const [records, setRecords] = useState<BridgeRecord[]>([]);
  const personalIds = personalSessionIds(terminal, settings?.terminal);
  /** Every waiting card of every session and delegated run, in the order they came; one is shown at a time. */
  const { queue: cardQueue, cards } = useCardQueue();
  const [hasVault, setHasVault] = useState(false);
  const [identity, setIdentity] = useState<IdentityHint[]>([]);
  /** Some delegated run is kept: its result and stop stay offered with no connection chosen (delegate-task §3). */
  const [delegateKept, setDelegateKept] = useState(false);
  /** The kept runs as the panel's delegate section shows them. */
  const [delegateRuns, setDelegateRuns] = useState<readonly DelegateRecord[]>([]);
  const latest = useRef({ settings, target, folders, agentTabs, personalIds, terminal, lanes, lifecycle });
  latest.current = { settings, target, folders, agentTabs, personalIds, terminal, lanes, lifecycle };
  const link = useRef<BridgeLink | null>(null);
  // Each terminal session is followed by its own id: one ending releases only its own calls and masks.
  const terminalIds = ownTerminalSessions(terminal);
  const terminalKey = terminalIds.join('\n');
  const runningIds = useRef<string[]>([]);
  useEffect(() => {
    const ended = endedTerminalSessions(runningIds.current, terminalIds);
    runningIds.current = terminalIds;
    // Masks follow the terminal session itself, not personal access: switching that off or a workspace list
    // change must not unmask what was already filled. A closing panel keeps the stored references too.
    for (const id of ended) {
      setTerminalGrant(id, undefined);
      link.current?.cancelTerminal(id);
      void endPersonalSessionMasks(id);
    }
  }, [terminalKey]);
  useEffect(() => () => {
    for (const id of runningIds.current) link.current?.cancelTerminal(id);
  }, []);
  // Slow or stuck tabs (workspaces §5.2, §5.3): a card each, and a recheck when Chrome says a tab was discarded or frozen.
  useEffect(() => {
    const stopFollowing = followTabHealth({
      cards: cardQueue,
      stop: (lane) => {
        for (const session of mcp.current?.sessionsOf(lane) ?? []) link.current?.cancelSession(session);
        laneStops.stop(lane);
      },
      lanes: () => latest.current.lanes,
      goTo: (tabId) => void goToTab(tabId),
    });
    // The fields a person cannot see on a page the AI reads: a notice per tab, gone when the tab navigates or closes.
    const stopHidden = followHiddenItems({ cards: cardQueue, goTo: (tabId) => void goToTab(tabId) });
    const onUpdated = (tabId: number, info: { discarded?: boolean; frozen?: boolean; url?: string }) => {
      if (info.discarded !== undefined || info.frozen !== undefined) void tabHealth.onTabChanged(tabId);
      if (info.url) hiddenItems.clear(tabId);
    };
    const onRemoved = (tabId: number) => hiddenItems.clear(tabId);
    chrome.tabs?.onUpdated?.addListener(onUpdated);
    chrome.tabs?.onRemoved?.addListener(onRemoved);
    return () => {
      stopFollowing();
      stopHidden();
      chrome.tabs?.onUpdated?.removeListener(onUpdated);
      chrome.tabs?.onRemoved?.removeListener(onRemoved);
    };
  }, [cardQueue]);
  useEffect(() => {
    const refresh = () => {
      // Offered while the vault is locked too: the call gets the user to open it in the panel.
      bridgeVault()
        .then((v) => setHasVault(!!v.vault?.length || v.vaultLocked))
        .catch(() => setHasVault(false));
      loadIdentityHints()
        .then(setIdentity)
        .catch(() => setIdentity([]));
    };
    refresh();
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (VAULT_STORAGE_KEY in changes || VAULT_SESSION_KEY in changes) refresh();
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    return () => chrome.storage?.onChanged?.removeListener(onChanged);
  }, []);
  /**
   * Per MCP lane: the last full snapshot it got (so action results can send only what changed),
   * the tab it last worked in, any active secret values to mask from tool outputs, its own "allow
   * this session", and the tabs it may close (opened by it, or by a page during its calls).
   */
  const sessions = useRef(new Map<LaneId, BridgeSession>());
  /** Which hub session works in which lane, and the proofs that bring a lane back (§3.4). */
  const mcp = useRef<McpLanes | null>(null);

  useEffect(() => {
    if (!agentTabs) return;
    const offRemoved = agentTabs.onRemoved((tabId) => {
      for (const session of sessions.current.values()) {
        session.closable.delete(tabId);
        if (session.current === tabId) session.current = null;
      }
    });
    const offReplaced = agentTabs.onReplaced((oldId, newId) => {
      for (const session of sessions.current.values()) {
        if (session.closable.has(oldId)) {
          session.closable.delete(oldId);
          session.closable.add(newId);
        }
        if (session.current === oldId) session.current = newId;
      }
    });
    return () => {
      offRemoved();
      offReplaced();
    };
  }, [agentTabs]);

  const cfg = settings?.bridge;
  const enabled = !!cfg?.enabled && !!cfg.token;
  const port = cfg?.port ?? DEFAULT_PORT;
  const token = cfg?.token ?? '';
  const sites = settings ? sitePolicy(settings) : undefined;
  // A lane's folder grant changed (the user applied rights, or a proven terminal lane took its session's): the folders the file
  // tools are offered for changed with it, so this renders again and the clients are sent the new list (toolsKey below).
  const [, setGrantTick] = useState(0);
  useEffect(() => subscribeLaneGrants(() => setGrantTick((n) => n + 1)), []);
  // A lane was locked or unlocked for saved info, or opened or ended: the list is one for all sessions, so it leaves the
  // saved-info tools out only while every live session's lane is locked. A call of one is still refused per lane.
  useEffect(() => lanes.store.onSavedInfoChange(() => setGrantTick((n) => n + 1)), [lanes.store]);
  const savedInfoHidden = lanes.store.allMcpLanesLocked();
  const tools = settings
    ? bridgeToolDefs({ personal: !!personalIds.length, folderRights: offeredFolderRights(() => folders), sites, toolGroups: settings.toolGroups, hasVault, identity, reader: readerChoice(settings), savedInfoHidden, delegate: { models: delegateLabels(settings), kept: delegateKept } })
    : [];
  const toolsKey = JSON.stringify(tools);

  const push = (r: Omit<BridgeRecord, 'id' | 'at'>) => {
    const id = uid++;
    setRecords((xs) => [...xs.slice(-(MAX_RECORDS - 1)), { ...r, id, at: Date.now() }]);
    return id;
  };
  const patch = (id: number, p: Partial<BridgeRecord>) => setRecords((xs) => xs.map((x) => (x.id === id ? { ...x, ...p } : x)));
  // The user is likely in the terminal: Chrome took a folder's access back, and only they can give it again.
  const callRecords: CallRecords = { push, patch, folderLost: (client) => notifyFolder(client) };

  const ask = (what: string, kind: AskKind, client: string, signal: AbortSignal, tab: string, show: (p: BridgePending | null) => void, site?: string, offer?: AskOffer) =>
    bridgeAsk({
      what,
      kind,
      client,
      offer,
      tab,
      site,
      signal,
      show,
      // The user is likely in the terminal, not looking at the panel.
      notify: () =>
        attention(
          `bridge-confirm-${uid++}`,
          kind === 'upload'
            ? t(`${client}가 파일을 올리려고 합니다: ${what}. 사이드 패널에서 허용하거나 거부하세요.`, `${client} wants to upload a file: ${what}. Allow or deny it in the side panel.`)
            : kind === 'eval'
              ? t(`${client}가 JavaScript를 실행하려고 합니다. 사이드 패널에서 코드를 확인하고 허용하거나 거부하세요.`, `${client} wants to evaluate JavaScript. Review the code and allow or deny it in the side panel.`)
              : kind === 'request'
                ? t(`${client}가 요청을 다시 보내려고 합니다: ${what}. 사이드 패널에서 허용하거나 거부하세요.`, `${client} wants to send a request again: ${what}. Allow or deny it in the side panel.`)
                : t(`${client}가 "${what}"을(를) 누르려고 합니다. 사이드 패널에서 허용하거나 거부하세요.`, `${client} wants to click "${what}". Allow or deny it in the side panel.`),
        ),
    });

  /** The user is likely in the terminal: a notification points them to the approval card. Returns how to clear it. */
  const notifyFolder = (client: string) =>
    chrome.notifications
      ?.create(`bridge-folder-${uid++}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'Palinurus',
        message: t(`${client}가 연결된 폴더를 읽지 못했습니다. 사이드 패널 채팅창 아래 "폴더"에서 허용을 눌러 주세요.`, `${client} could not read a connected folder. Press Allow under "Folders" below the chat box in the side panel.`),
      })
      .catch(() => {});
  const notifyIdentity = (client: string) =>
    attention(`bridge-identity-${uid++}`, t(`${client}가 본인정보를 입력하려고 합니다. 사이드 패널에서 확인하세요.`, `${client} wants to fill your identity details. Answer it in the side panel.`));

  /** Each MCP lane's indicators, kept between its calls and taken away once it goes quiet. */
  const activities = useRef(new Map<LaneId, { reporter: ActivityReporter; idle?: ReturnType<typeof setTimeout> }>());
  /** The lane's own: two sessions of one client each show their name (Claude Code ①, Claude Code ②) and their own tab group title. */
  const activityOf = (lane: Lane, client: string) => {
    let a = activities.current.get(lane.id);
    if (!a) activities.current.set(lane.id, (a = { reporter: new ActivityReporter('mcp', lane.name, brandOf(client), undefined, lane.id) }));
    clearTimeout(a.idle);
    return a;
  };
  const endActivity = (lane: LaneId) => {
    const a = activities.current.get(lane);
    if (!a) return;
    clearTimeout(a.idle);
    void a.reporter.end();
    activities.current.delete(lane);
  };
  const endActivities = () => {
    for (const a of activities.current.values()) {
      clearTimeout(a.idle);
      void a.reporter.end();
    }
    activities.current = new Map();
  };

  /** The panel's delegated runs: made at the first delegation, kept for the panel's life. */
  const delegates = useRef<PanelDelegates | null>(null);
  const refreshKept = () => {
    const runs = delegates.current?.manager.records() ?? [];
    setDelegateKept(!!runs.length);
    setDelegateRuns(runs);
  };
  const delegatesNow = (): PanelDelegates =>
    (delegates.current ??= createPanelDelegates({
      lanes: () => latest.current.lanes,
      target: () => latest.current.target,
      agentTabs: () => latest.current.agentTabs,
      cards: cardQueue,
      // The parent's tab now works for the run: its snapshot, its place as the current tab and its close right go.
      onLent: ({ parent, tab }) => {
        const own = sessions.current.get(parent);
        if (!own) return;
        own.memo = {};
        own.closable.delete(tab);
        if (own.current === tab) own.current = null;
      },
      onChange: () => refreshKept(),
    }));

  /** A terminal session belongs to the lane it was first proven on: another live lane's proof of it is no claim (a hub replaying a CLI's call). */
  const ownedByOtherLane = (v: VerifiedSession, lane: LaneId | undefined): VerifiedSession => {
    if (!v.sessionId || !lane) return v;
    const store = latest.current.lanes.store;
    if (claimTerminalLane(lane, v.sessionId, (l) => { const o = store.get(l); return !!o && !o.done; })) return v;
    return { confirmId: REFUSED_SESSION_ID, refused: 'its terminal session is already proven on another MCP session' };
  };
  /**
   * delegate_task, get_delegate_result and stop_delegate. The run's owner is the session's lane, so
   * a session that proved itself on a new connection keeps its runs. Starting takes the run lock
   * like any action (it lends a tab); a result or a stop never does and comes beside the queue.
   */
  /**
   * The call's terminal session id as it may be used: only with the proof its MCP process made for this
   * very call (an older MCP server makes none, so counts as no claim). A refused claim is recorded for the user.
   */
  const claimSession = (call: BridgeCall, lane: LaneId | undefined): VerifiedSession => {
    const verified = verifyTerminalClaim(call.provenSessionId, call.sessionId, ownTerminalSessions(latest.current.terminal));
    const v = ownedByOtherLane(verified, lane);
    if (v.refused) {
      push({ client: clientLabel(call.client), name: call.name, label: `Terminal session id refused: ${v.refused}`, status: 'declined', ...(lane ? { lane } : {}) });
    }
    return v;
  };

  const runDelegate = async (call: BridgeCall, signal: AbortSignal, settings: Settings): Promise<CallResult> => {
    const offer = { models: delegateLabels(settings), kept: !!delegates.current?.manager.records().length };
    if (!delegateToolDefs(offer).some((d) => d.name === call.name)) {
      return { text: `"${call.name}" is not available in Palinurus now (no model connection is chosen for delegated work: the user chooses one in Settings → MCP connection).`, error: true };
    }
    const direct = DIRECT_DELEGATE_TOOLS.has(call.name);
    let laneId: LaneId | undefined;
    if (direct) {
      // A result or a stop reads what the session's lane owns: a session without one gets none made for it.
      laneId = (await mcp.current?.existingLane(call.session, signal, scopeOf(call)))?.id;
      if (signal.aborted) return { text: 'Cancelled.', error: true };
    } else {
      const found = await mcp.current?.laneFor(call.session, call.client, signal, scopeOf(call));
      if (!found || signal.aborted) return { text: SESSION_GONE, error: true };
      if (!found.ok) return { text: found.reason === 'full' ? TOO_MANY_SESSIONS : found.reason === 'cancelled' ? 'Cancelled.' : SESSION_GONE, error: true };
      laneId = found.lane.id;
    }
    // No lane: an owner no run has, so the run asked for answers as unknown.
    const owner = laneId ?? `no-lane:${call.session}`;
    // A start lends a tab of the requester's workspace (or opens one of the run's own): it counts as acting there.
    const taken = direct || !laneId ? { release: () => undefined } : await takeWorkspace(laneId, signal);
    if ('refused' in taken) return taken.refused;
    const { release } = taken;
    const client = clientLabel(call.client);
    const claim = claimSession(call, laneId);
    const id = push({ client, name: call.name, label: describeDelegateCall(call), status: 'running', ...ownerOf(laneId, claim.sessionId, ownTerminalSessions(latest.current.terminal)) });
    const began = Date.now();
    const { manager } = delegatesNow();
    try {
      const r = await runDelegateCall(call, {
        manager,
        settings,
        owner,
        client,
        vault: bridgeVault,
        // What this session's calls hide from it stays hidden in its runs' results too.
        secrets: () => (laneId ? sessions.current.get(laneId)?.secrets : undefined) ?? [],
        signal,
        // As for the session's own calls, read live before each action of the run (workspaces §8: "every MCP space and its delegations").
        forceConfirm: () => confirmRiskyInForce(false, latest.current.terminal, claim.confirmId),
        chooseFolders: async (model, task) => {
          if (!laneId || !latest.current.settings?.sessionScreen) return;
          const rights = rightsOf(laneId, claim.sessionId);
          const parent = async (): Promise<import('../lib/delegate').FolderGrant[]> =>
            latest.current.settings?.sessionScreen ? rights().map(({ folder, right }) => ({ folder, access: right === 'rw' ? 'write' : 'read' })) : [];
          const available = await parent();
          const names = uniqueNames(available.map(({ folder }) => folder));
          const items = available.map(({ folder, access }, i) => ({ id: folder.id, name: names[i].name, writable: access === 'write' }));
          if (!items.length) return;
          const key = call.id + ':delegate-folders';
          const show = laneCard(latest.current.lanes, laneId, 'approval', key, cardQueue.slot(key, 'confirm', { label: client, lane: laneId }));
          return waitForCard<import('../lib/delegate').DelegateScope | undefined>(signal, undefined, (done) => {
            show({
              what: task, client: client + ' → ' + model, kind: 'click',
              folders: { items, grant: (folders) => done({ folders, parent }) },
              answer: () => done(undefined),
            });
            const clear = attention(key, t('위임할 폴더 권한을 선택하세요.', 'Choose folders for the delegation.'));
            return () => { show(null); clear(); };
          });
        },
        // The requester's lock on saved info holds for its runs too (workspaces §3.3).
        ...(laneId ? { savedInfoLocked: () => latest.current.lanes.store.savedInfoLocked(laneId) } : {}),
        autoAllowHook: delegateAutoAllow(client, (event) => latest.current.terminal?.audit(event, claim.sessionId ?? null)),
      });
      patch(id, { status: r.error ? 'error' : 'ok', ms: Date.now() - began, detail: r.text });
      return r;
    } catch (e) {
      return recordFailure(callRecords, id, `Error: ${(e as Error).message}`);
    } finally {
      release();
      refreshKept();
    }
  };

  /** The folders a lane's file tools may use, resolved at every call from the setting, the lane's rights and the connected folders. */
  const rightsOf = (laneId: string, verifiedSessionId: string | undefined) =>
    laneFolderRights(laneId, {
      enabled: () => !!latest.current.settings?.sessionScreen,
      connected: () => latest.current.folders,
      // Every start of the panel's own CLI sessions has an explicit grant (an empty one for no project), so a lane without one is external or not proven yet.
      defaultWhenNoGrant: 'none',
    });

  /**
   * list_tabs: never behind the session's action queue or the workspace lock, so it answers while an action is
   * stuck. The session's own assigned tabs only (none: an empty list, no lane is made for it); no page script.
   */
  const runListTabs = async (call: BridgeCall, signal: AbortSignal, settings: Settings): Promise<CallResult> => {
    const lane = await mcp.current?.existingLane(call.session, signal, scopeOf(call));
    if (signal.aborted) return { text: 'Cancelled.', error: true };
    const store = latest.current.lanes.store;
    const own = lane ? sessions.current.get(lane.id) : undefined;
    const sessionId = claimSession(call, lane?.id).sessionId;
    const ctx = { activeSecrets: own?.secrets, turnSecrets: new Set<string>(), rawRequestSites: rawRequestSites(settings) };
    const owner = ownerOf(lane?.id, sessionId, ownTerminalSessions(latest.current.terminal));
    return runRecorded(callRecords, clientLabel(call.client), call.name, describeCall(call.name, call.args), () => listTabsOutput({ ids: lane ? store.tabsOf(lane.id) : [], aliases: lane ? store.aliasNumbers(lane.id) : new Map(), current: own?.current ?? undefined, mask: maskContextOf(ctx) }), owner);
  };

  const run = async (call: BridgeCall, signal: AbortSignal): Promise<CallResult> => {
    const { settings, folders, agentTabs: tabsCtrl } = latest.current;
    if (!settings) return { text: 'Palinurus is still starting.', error: true };
    if (DELEGATE_TOOL_NAMES.has(call.name)) return runDelegate(call, signal, settings);
    if (call.name === 'list_tabs') return runListTabs(call, signal, settings);
    const sites = sitePolicy(settings);
    // The same reading as the offered list's: a locked vault is offered, and so it is run.
    const { vault, vaultLocked } = await bridgeVault();
    const identityNow = await loadIdentityHints();
    // Enforced here, not only by the list: a client may call a tool it was not offered.
    const reader = readerChoice(settings);
    const personalFor = (id: string | undefined) => !!id && latest.current.personalIds.includes(id);
    const unavailable = (personal: boolean): CallResult | undefined =>
      bridgeToolDefs({ personal, folderRights: offeredFolderRights(() => folders), sites, toolGroups: settings.toolGroups, vault, vaultLocked, identity: identityNow, reader }).some((d) => d.name === call.name)
        ? undefined
        : { text: `"${call.name}" is not available in Palinurus now${/file/.test(call.name) ? ' (no local folder is connected: the user connects one with the Folders button under the chat box in the Palinurus side panel)' : ''}.`, error: true };
    // The claimed id decides what is offered here; it is checked again below, once the lane that claims it is known.
    const early = unavailable(personalFor(call.sessionId));
    if (early) return early;
    // The session's lane: made on its first call, or the one it proved it had before (§3.4).
    // Its proof was waited for before the call joined the queue (see admit).
    const found = await mcp.current?.laneFor(call.session, call.client, signal, scopeOf(call));
    if (!found || signal.aborted) return { text: SESSION_GONE, error: true };
    if (!found.ok) return { text: found.reason === 'full' ? TOO_MANY_SESSIONS : found.reason === 'cancelled' ? 'Cancelled.' : SESSION_GONE, error: true };
    const lane = found.lane;
    const claim = claimSession(call, lane.id);
    const personal = personalFor(claim.sessionId);
    if (personalFor(call.sessionId) && !personal) {
      const refused = unavailable(personal);
      if (refused) return refused;
    }
    // The workspace's lock, taken before anything else is awaited (a new tab, the page): an automation run cannot start in between.
    // Another call in this workspace (a connection of the same session that was just replaced, a run it started) is waited for.
    const taken = await takeWorkspace(lane.id, signal);
    if ('refused' in taken) return taken.refused;
    const call$ = linkedAbort(signal);
    try {
      return await runInLane(call, call$, lane, { settings, folders, tabsCtrl, sites, vault, vaultLocked, identityNow, reader, sessionId: claim.sessionId, confirmSessionId: claim.confirmId, personal });
    } finally {
      call$.dispose();
      taken.release();
    }
  };

  /** A file-only call of a lane that has no tab yet: it gets none (tabs are assigned at the first browser call). */
  const runTabless = async (call: BridgeCall, signal: AbortSignal, lane: Lane, sessionId: string | undefined, base: Pick<ToolContext, 'folderRights' | 'sites' | 'toolGroups'>): Promise<CallResult> => {
    let own = sessions.current.get(lane.id);
    if (!own) sessions.current.set(lane.id, (own = newBridgeSession()));
    const ctx: ToolContext = { ...base, browser: new BrowserController(chrome.tabs.TAB_ID_NONE, signal), vision: IMAGE_TOOLS.has(call.name), signal, clientId: readClient(lane.id), activeSecrets: own.secrets, turnSecrets: new Set<string>() };
    const owner = ownerOf(lane.id, sessionId, ownTerminalSessions(latest.current.terminal));
    return runRecorded(callRecords, clientLabel(call.client), call.name, describeCall(call.name, call.args), () => executeTool(call.name, call.args, ctx), owner);
  };

  /** Calls running in all workspaces now: the agent tabs are idle only when none runs (one workspace ending must not stop the others' protection). */
  const runningCount = useRef(0);
  const runningCalls = {
    begin: () => {
      runningCount.current += 1;
      latest.current.agentTabs?.setRunning(true);
    },
    end: () => {
      runningCount.current = Math.max(0, runningCount.current - 1);
      latest.current.agentTabs?.setRunning(runningCount.current > 0);
    },
  };

  type RunBase = {
    settings: Settings;
    folders: FolderSource[];
    tabsCtrl?: AgentTabsController;
    sites: ReturnType<typeof sitePolicy>;
    vault: Awaited<ReturnType<typeof bridgeVault>>['vault'];
    vaultLocked: boolean;
    identityNow: IdentityHint[];
    reader: ReturnType<typeof readerChoice>;
    sessionId?: string;
    /** What confirmRiskyInForce is asked about: the session id, or an unknown one when the claim was refused. */
    confirmSessionId?: string;
    personal: boolean;
  };

  const runInLane = async (call: BridgeCall, call$: ReturnType<typeof linkedAbort>, lane: Lane, base: RunBase): Promise<CallResult> => {
    const { settings, tabsCtrl, sites, vault, vaultLocked, identityNow, reader, sessionId, confirmSessionId, personal } = base;
    const signal = call$.signal;
    const laneStore = latest.current.lanes.store;
    markTerminalLane(lane.id, sessionId);
    if (TABLESS_TOOLS.has(call.name) && laneStore.tabsOf(lane.id).length === 0) return runTabless(call, signal, lane, sessionId, { folderRights: rightsOf(lane.id, sessionId), sites, toolGroups: settings.toolGroups });
    // The lane's own tabs; its first browser call claims the picked tab, else the viewed one, else a new tab.
    // The panel's target is read when the tabs are decided, not as it was when the call came in.
    const start = await laneRunTabs(latest.current.lanes, lane.id, () => latest.current.target, tabsCtrl).catch((e: Error) => ({ error: `Error: ${e.message}` }));
    if ('error' in start) {
      // An unproven lane behind an outdated hub: say why, so the agent can tell the user what to restart.
      const stale = start.error === NO_TAB_UNPROVEN ? link.current?.staleHub : null;
      return { text: stale ? staleHubToolError(stale) : start.error, error: true };
    }
    const ids = [...start.ids];
    const client = clientLabel(call.client);
    // A typed value may go into a password field: shown once known not to be one.
    const label = describeCall(call.name, call.name === 'type' ? { ...call.args, text: MASK } : call.args);
    const id = push({ client, name: call.name, label, status: 'running', ...ownerOf(lane.id, sessionId, ownTerminalSessions(latest.current.terminal)) });
    let session = sessions.current.get(lane.id);
    if (!session) sessions.current.set(lane.id, (session = newBridgeSession()));
    const own = session;
    if (start.opened != null) {
      own.closable.add(start.opened);
    }
    // The user's CAPTCHA answer: hidden for this call only, kept nowhere, gone when it returns.
    const turnSecrets = new Set<string>();
    const work = activityOf(lane, client);
    // The cards this call shows: while one waits, the lane's tab group is red.
    const owner = { label: lane.name, lane: lane.id };
    const card = <K extends CardKind>(kind: PendingKind, name: string, cardKind: K) =>
      freshCards<CardKinds[K]>(`${call.id}:${name}`, (id) => laneCard(latest.current.lanes, lane.id, kind, id, cardQueue.slot(id, cardKind, owner)));
    // T1, T2… are the lane's: numbered by the lane store, resolved only among the lane's tabs.
    const sync = new LaneScopeSync(laneStore, lane.id, ids);
    let taken: string | undefined;
    const scope: TabScope = new TabScope(ids, start.current ?? own.current ?? ids[0], new Map(laneStore.aliasNumbers(lane.id)), {
      signal,
      // Its own: one client cannot close a tab another client opened.
      closable: own.closable,
      maxAgentTabs: MAX_AGENT_TABS,
      onChange: (_next, cur) => {
        // Tabs it opened (or a page opened) join the lane; tabs it closed leave it. A tab another
        // lane has is taken out of the scope again (that change reports itself).
        if (sync.apply(scope)) return;
        latest.current.lanes.changed();
        own.current = cur;
      },
      ownOpenerOnly: true,
      onAgentTabOpened: (tabId) => latest.current.agentTabs?.register(tabId),
      onAgentTabClosed: (tabId) => latest.current.agentTabs?.unregister(tabId),
      onTabUsed: (tabId) => latest.current.agentTabs?.touch(tabId),
      onTabReplaced: (oldId, newId) => {
        laneStore.tabReplaced(oldId, newId);
        latest.current.agentTabs?.replace(oldId, newId);
      },
    });
    // A tab the lane loses meanwhile leaves the call; losing the one it works in stops the call.
    const unwatch = watchLaneTabs({
      store: laneStore,
      lane: lane.id,
      scope,
      sync,
      onCurrentLost: (tab) => {
        taken = scope.alias(tab);
        call$.abort();
      },
    });
    runningCalls.begin();
    try {
      await scope.begin();
      const askInScope = async (what: string, kind: AskKind, host?: string, offer?: AskOffer) => {
        const browser = scope.browser();
        const tab = scope.alias(browser.tabId);
        const site = hostOfUrl(host) ?? host ?? hostOfUrl((await browser.tab().catch(() => undefined))?.url);
        return ask(what, kind, client, signal, tab, card('approval', 'ask', 'confirm'), site, offer);
      };
      // Each risky press by this client ends in one audit event, queued until the helper is there.
      const autoHook = {
        by: client,
        check: (action: PressedAction) => autoAllow.check(action),
        record: (outcome: RiskyOutcome) => latest.current.terminal?.audit(riskyAuditEvent(outcome, client), sessionId ?? null),
      };
      const ctx: ToolContext = {
        browser: scope.browser(),
        tabs: scope,
        workspace: { lane: lane.id, name: lane.name },
        folderRights: rightsOf(lane.id, sessionId),
        vision: IMAGE_TOOLS.has(call.name),
        signal,
        memo: own.memo,
        // The session's own record: it lasts as long as the client's session does.
        conversation: own,
        clientId: readClient(lane.id),
        sites,
        toolGroups: settings.toolGroups,
        rawRequestSites: rawRequestSites(settings),
        resendLimits: { perSecond: settings.resendPerSecond, cap: settings.resendCap },
        pageDetail: settings.pageDetail,
        vault,
        vaultLocked,
        identity: identityNow,
        savedInfoLocked: () => laneStore.savedInfoLocked(lane.id),
        reader,
        // The user is likely in the terminal: a notification points to the notice; the call waits as long as approvals do.
        captchaNotice: captchaAsker(card('help', 'captcha', 'captcha'), client, (n) =>
          // The origin, not the tab's title: the page writes its title, and a notification looks like Palinurus speaking.
          attention(`bridge-captcha-${uid++}`, t(`${client}의 작업이 ${n.origin || '페이지'}의 보안 확인(CAPTCHA)에 막혔습니다. Palinurus 패널에서 확인해 주세요.`, `${client} is blocked by a CAPTCHA on ${n.origin || 'a page'}. See the Palinurus panel.`)),
        ),
        captchaWaitMs: ANSWER_WAIT_MS,
        confirmIdentity: identityAsker(signal, card('approval', 'identity', 'identity'), client, () => notifyIdentity(client)),
        unlockVault: vaultUnlocker(signal, card('help', 'unlock', 'unlock'), client, () => notifyIdentity(client)),
        personal: personal && sessionId ? {
          sessionId,
          audit: event => {
            if (latest.current.personalIds.includes(sessionId)) latest.current.terminal?.auditPersonal(event, sessionId);
          },
          current: () => latest.current.personalIds.includes(sessionId),
          confirmFill: rows => waitForCard<boolean[] | null>(signal, null, answer => {
            const show = card('approval', 'fill', 'personal');
            show({ rows, client, id: call.id, answer });
            const hide = attention(`bridge-fill-${uid++}`, t('개인 정보를 입력할 사이트를 확인하세요.', 'Review the site requesting personal information.'));
            return () => { show(null); hide(); };
          }),
          ask: request => waitForCard<PersonalAnswer | null>(signal, null, answer => {
            const show = card('help', 'personal', 'personal');
            show({ ...request, client, id: call.id, answer });
            const hide = attention(`bridge-personal-${uid++}`, t('사이드 패널에서 개인 정보 요청을 확인하세요.', 'Check the personal information request in the side panel.'));
            return () => { show(null); hide(); };
          }),
        } : undefined,
        activeSecrets: own.secrets,
        turnSecrets,
        confirmEval: expression => askInScope(expression, 'eval').then(c => c !== 'deny'),
        evalAlwaysAllowed: settings.alwaysAllowEval === true,
        confirm: !confirmRiskyInForce(settings.confirmRisky, latest.current.terminal, confirmSessionId) ? undefined : allowingConfirm(askInScope, own.allowance, undefined, autoHook),
        // A resend that can change data is always asked about (or auto-allowed), even with risky-click questions off.
        confirmResend: allowingConfirm(askInScope, own.allowance, undefined, autoHook),
        // A local file going to a page is always asked about, even with "Ask before clicking pay / buy / delete / send" off.
        confirmUpload: allowingUpload((what, host) => askInScope(what, 'upload', host).then(c => c !== 'deny'), autoHook),
        activity: work.reporter,
      };
      const out = await executeTool(call.name, call.args, ctx);
      if (taken) return recordFailure(callRecords, id, tabTakenAway(taken));
      recordOutcome(callRecords, id, client, describeCall(call.name, call.args), out, scope.alias(ctx.browser.tabId));
      return { text: withNote(out.text, start.note), images: out.images, error: out.error, declined: out.declined };
    } catch (e) {
      return recordFailure(callRecords, id, taken ? tabTakenAway(taken) : `Error: ${(e as Error).message}`);
    } finally {
      turnSecrets.clear();
      // A client's calls come one after another: the indicators stay until it has been quiet a while.
      clearTimeout(work.idle);
      work.idle = setTimeout(() => endActivity(lane.id), MCP_IDLE_MS);
      unwatch();
      scope.end();
      own.current = scope.current;
      runningCalls.end();
    }
  };
  /** The terminal CLI's own MCP session (its calls carry the terminal's session id): its lane's group keeps the terminal labels. */
  const markTerminalLane = (lane: LaneId, sessionId?: string) => {
    if (!sessionId || !ownTerminalSessions(latest.current.terminal).includes(sessionId)) return;
    latest.current.lanes.markTerminal(lane, sessionId);
    // The session's start rights become its lane's grant once the lane is proven to be its own (sessionId is the proven id).
    grantProvenTerminalLane(lane, sessionId);
  };
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!enabled) {
      endActivities();
      setStatus({ state: 'off' });
      return;
    }
    // A new link (turned on again, other port or token): the lanes of the old one ended with it.
    sessions.current = new Map();
    const lanes = new McpLanes({
      store: latest.current.lanes.store,
      // The link announces SESSION_PROOF_CAP: a session without a key then never had its `register` forwarded.
      stamps: callStamps,
      requireKeys: true,
      challenge: (session, nonce) => link.current?.challenge(session, nonce),
      // The session's delegated runs go on through a drop, and stop when it ends or does not come back in time (delegate-task §4.6).
      lifecycle: {
        bridgeDropped: (owner) => {
          delegates.current?.manager.bridgeDropped(owner);
          latest.current.lifecycle?.bridgeDropped(owner);
        },
        bridgeReturned: (owner) => {
          delegates.current?.manager.bridgeReturned(owner);
          latest.current.lifecycle?.bridgeReturned(owner);
        },
        endSession: (owner) => {
          delegates.current?.manager.endSession(owner);
          refreshKept();
          latest.current.lifecycle?.endSession(owner);
        },
      },
      // The lane is gone for good: its read state (collected text, image ids) and its session go too.
      // It stays in the store, ended, while its ✓ tab group is shown (useScopeGroup lets go of it then).
      onEnded: (lane) => {
        endClient(readClient(lane));
        void endPersonalSessionMasks(lane);
        sessions.current.delete(lane);
        tabHealth.clearLane(lane);
        endActivity(lane);
      },
      // Back on a proven new connection: the tabs stay, approvals and the last snapshot do not.
      onReturned: (lane) => {
        const kept = sessions.current.get(lane);
        if (kept) sessions.current.set(lane, { ...kept, memo: {}, allowance: newSessionAllowance() });
      },
      // The same process proved itself on a newer connection first: the older one's calls and cards stop.
      onSuperseded: (session) => link.current?.cancelSession(session),
      onChange: () => latest.current.lanes.changed(),
    });
    mcp.current = lanes;
    const forgetRead = (session: string) => {
      const lane = lanes.laneOf(session);
      if (lane) forgetClient(readClient(lane));
    };
    const l = new BridgeLink({
      port,
      token,
      onStatus: setStatus,
      run: (c, s) => runRef.current(c, s),
      // A delegated run's result and stop: never behind a browser action, never holding one up.
      direct: (c) => isDirectCall(c.name),
      // A session whose proof is under way waits here, outside the queue, so it holds up only itself.
      admit: async (c, s) => {
        if (isDirectCall(c.name)) await lanes.existingLane(c.session, s, scopeOf(c));
        else await lanes.laneFor(c.session, c.client, s, scopeOf(c));
      },
      onRegister: (session, key) => lanes.register(session, key),
      onAnswer: (session, nonce, signature) => void lanes.answer(session, nonce, signature),
      // The lane's signature decides whose call it is; the terminal's adds its claim only on top of it.
      proveCall: (call) => proveBridgeCall(lanes, terminalSecrets, call),
      // A client that said it is done takes its lane with it at once.
      onSessionEnd: (session) => lanes.end(session),
      // A client whose connection dropped keeps its lane for a while; it gets it back by proving its key.
      onSessionDrop: (session) => {
        forgetRead(session);
        lanes.drop(session);
      },
      // The bridge itself went away, and with it the connection of every client behind it.
      onDisconnect: () => {
        endActivities();
        for (const lane of sessions.current.keys()) forgetClient(readClient(lane));
        lanes.disconnect();
      },
    });
    link.current = l;
    // Locking a lane for saved info takes back what it waits for (unlock, approval and identity cards): its open calls stop.
    const lockStore = latest.current.lanes.store;
    const unwatchLocks = lockStore.onLocked((lane) => {
      if (!lockStore.get(lane)?.pending.length) return;
      for (const session of lanes.sessionsOf(lane)) l.cancelSession(session);
    });
    l.setTools(JSON.parse(toolsKey));
    setStatus({ state: 'waiting' });
    l.start();
    const closeCards = () => l.closeCards(waitingCards, PANEL_CLOSED);
    window.addEventListener('pagehide', closeCards);
    return () => {
      window.removeEventListener('pagehide', closeCards);
      unwatchLocks();
      l.stop();
      link.current = null;
      lanes.endAll();
      if (mcp.current === lanes) mcp.current = null;
    };
  }, [enabled, port, token]);

  // Folders, the site limit or the link-check setting changed: the clients get the new list.
  useEffect(() => {
    link.current?.setTools(JSON.parse(toolsKey));
  }, [toolsKey]);

  return { enabled, status, records, recordsFor: (lane: LaneId) => recordsFor(records, lane), cards, port, clear: () => setRecords([]), delegates: delegatePanelState(delegateRuns, delegates.current?.manager) };
}

export type BridgeState = ReturnType<typeof useBridge>;
