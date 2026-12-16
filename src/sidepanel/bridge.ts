import type { TerminalController } from './terminal';
import type { PersonalPending } from './components/PersonalCard';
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
import { MASK } from '../lib/agent/steps';
import { BridgeLink, type BridgeCall, type LinkStatus } from '../lib/bridge/link';
import { bridgeToolDefs, bridgeVault, personalSession, IMAGE_TOOLS } from '../lib/bridge/tools';
import { confirmRiskyInForce, endedTerminalSession } from '../lib/bridge/terminal-mode';
import { riskyAuditEvent } from '../lib/bridge/risky-audit';
import type { SnapshotMemo } from '../lib/browser/delta';
import { endClient, forgetClient } from '../lib/read/store';
import { MAX_AGENT_TABS } from '../lib/browser/agent-tabs';
import { TabScope } from '../lib/browser/tabscope';
import { isFolderPermissionError, type FolderSource } from '../lib/files/store';
import { t } from '../lib/i18n';
import { rawRequestSites, readerChoice, sitePolicy, type Settings } from '../lib/settings';
import { VAULT_SESSION_KEY, VAULT_STORAGE_KEY } from '../lib/vault/store';
import type { IdentityHint } from '../lib/identity/profile';
import { loadIdentityHints } from '../lib/identity/store';
import { identityAsker, vaultUnlocker, type IdentityPending, type UnlockPending } from './identity-ask';
import type { AgentTabsController, TargetTab } from './hooks';
import { ANSWER_WAIT_MS, PANEL_CLOSED, waitingCards, waitForCard, attention, bridgeAsk, type BridgePending } from './bridge-ask';
import { captchaAsker, type CaptchaPending } from './captcha-ask';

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
}

export type { BridgePending } from './bridge-ask';

/** What the panel keeps for one MCP client session (see useBridge's sessions). */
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

/** The read tools' client id of a bridge session (see ToolContext.clientId). */
const readClient = (session: string) => `mcp:${session}`;

const BUSY =
  'Palinurus is busy: a chat or automation run is using the browser in the side panel. Wait until it has finished and call the tool again, or ask the user.';

/**
 * Connects the panel to the MCP bridge while Settings → MCP connection is on, and runs the calls
 * of Claude Code, Codex and other MCP clients with the chat's tools, in the chat's tabs, under the
 * same site limit and with the same question before risky clicks.
 */
export function useBridge(
  settings: Settings | null,
  target: TargetTab,
  folders: FolderSource[],
  agentTabs?: AgentTabsController,
  terminal?: TerminalController,
) {
  const [status, setStatus] = useState<LinkStatus>({ state: 'off' });
  const [records, setRecords] = useState<BridgeRecord[]>([]);
  const [personalPending, setPersonalPending] = useState<PersonalPending | null>(null);
  const personalId = personalSession(terminal, settings?.terminal);
  const [pending, setPending] = useState<BridgePending | null>(null);
  const [identityPending, setIdentityPending] = useState<IdentityPending | null>(null);
  const [captchaPending, setCaptchaPending] = useState<CaptchaPending | null>(null);
  const [unlockPending, setUnlockPending] = useState<UnlockPending | null>(null);
  const [hasVault, setHasVault] = useState(false);
  const [identity, setIdentity] = useState<IdentityHint[]>([]);
  const latest = useRef({ settings, target, folders, agentTabs, personalId, terminal });
  latest.current = { settings, target, folders, agentTabs, personalId, terminal };
  const link = useRef<BridgeLink | null>(null);
  const terminalId = terminal?.session?.session_id;
  useEffect(() => () => {
    if (terminalId) link.current?.cancelTerminal(terminalId);
  }, [terminalId]);
  const maskedTerminal = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Masks follow the terminal session itself, not personal access: switching that off or a workspace list
    // change must not unmask what was already filled. A closing panel keeps the stored references too.
    const ended = endedTerminalSession(maskedTerminal.current, terminalId);
    maskedTerminal.current = terminalId;
    if (ended) void endPersonalSessionMasks(ended);
  }, [terminalId]);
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
   * Per client process: the last full snapshot it got (so action results can send only what
   * changed), the tab it last worked in, any active secret values to mask from tool outputs, its own
   * "allow this session", and the tabs it may close (opened by it, or by a page during its calls).
   */
  const sessions = useRef(new Map<string, BridgeSession>());
  /** T1, T2… for the clients' tabs, shared by all clients while the panel is open. */
  const aliases = useRef(new Map<number, number>());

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
      const n = aliases.current.get(oldId);
      if (n != null) {
        aliases.current.delete(oldId);
        aliases.current.set(newId, n);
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
  const tools = settings ? bridgeToolDefs({ personal: !!personalId, folders, sites, toolGroups: settings.toolGroups, hasVault, identity, reader: readerChoice(settings) }) : [];
  const toolsKey = JSON.stringify(tools);

  const push = (r: Omit<BridgeRecord, 'id' | 'at'>) => {
    const id = uid++;
    setRecords((xs) => [...xs.slice(-(MAX_RECORDS - 1)), { ...r, id, at: Date.now() }]);
    return id;
  };
  const patch = (id: number, p: Partial<BridgeRecord>) => setRecords((xs) => xs.map((x) => (x.id === id ? { ...x, ...p } : x)));

  const ask = (what: string, kind: AskKind, client: string, signal: AbortSignal, tab: string, site?: string, offer?: AskOffer) =>
    bridgeAsk({
      what,
      kind,
      client,
      offer,
      tab,
      site,
      signal,
      show: setPending,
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

  /** Each MCP client's indicators, kept between its calls and taken away once it goes quiet. */
  const activities = useRef(new Map<string, { reporter: ActivityReporter; idle?: ReturnType<typeof setTimeout> }>());
  const activityOf = (client: string) => {
    let a = activities.current.get(client);
    if (!a) activities.current.set(client, (a = { reporter: new ActivityReporter('mcp', client, brandOf(client)) }));
    clearTimeout(a.idle);
    return a;
  };
  const endActivities = () => {
    for (const a of activities.current.values()) {
      clearTimeout(a.idle);
      void a.reporter.end();
    }
    activities.current = new Map();
  };

  const run = async (call: BridgeCall, signal: AbortSignal): Promise<CallResult> => {
    const { settings, target, folders, agentTabs: tabsCtrl } = latest.current;
    if (!settings) return { text: 'Palinurus is still starting.', error: true };
    const sites = sitePolicy(settings);
    // The same reading as the offered list's: a locked vault is offered, and so it is run.
    const { vault, vaultLocked } = await bridgeVault();
    const identityNow = await loadIdentityHints();
    // Enforced here, not only by the list: a client may call a tool it was not offered.
    const reader = readerChoice(settings);
    const sessionId = call.sessionId;
    const personal = !!sessionId && sessionId === latest.current.personalId;
    if (!bridgeToolDefs({ personal, folders, sites, toolGroups: settings.toolGroups, vault, vaultLocked, identity: identityNow, reader }).some((d) => d.name === call.name)) {
      return { text: `"${call.name}" is not available in Palinurus now${/file/.test(call.name) ? ' (no local folder is connected: the user connects one with the Folders button under the chat box in the Palinurus side panel)' : ''}.`, error: true };
    }
    if (runLock.busy) return { text: BUSY, error: true };
    // The chat's tabs; with none picked, the tab being viewed now, kept for the next calls.
    let ids = target.scopeIds;
    if (!ids.length) {
      const viewing = target.viewing?.id;
      if (viewing == null) return { text: 'Palinurus has no tab to work in: the user should open a web page in this Chrome window.', error: true };
      ids = [viewing];
      target.setScope(ids, 'chat');
    }
    const client = clientLabel(call.client);
    // A typed value may go into a password field: shown once known not to be one.
    const label = describeCall(call.name, call.name === 'type' ? { ...call.args, text: MASK } : call.args);
    const id = push({ client, name: call.name, label, status: 'running' });
    let session = sessions.current.get(call.session);
    if (!session) sessions.current.set(call.session, (session = newBridgeSession()));
    const own = session;
    runLock.set(true);
    tabsCtrl?.setRunning(true);
    // The user's CAPTCHA answer: hidden for this call only, kept nowhere, gone when it returns.
    const turnSecrets = new Set<string>();
    const work = activityOf(client);
    const scope = new TabScope(ids, own.current ?? ids[0], aliases.current, {
      signal,
      // Its own: one client cannot close a tab another client opened.
      closable: own.closable,
      maxAgentTabs: MAX_AGENT_TABS,
      onChange: (next, cur) => {
        latest.current.target.setScope(next);
        own.current = cur;
      },
      onAgentTabOpened: (tabId) => latest.current.agentTabs?.register(tabId),
      onAgentTabClosed: (tabId) => latest.current.agentTabs?.unregister(tabId),
      onTabUsed: (tabId) => latest.current.agentTabs?.touch(tabId),
      onTabReplaced: (oldId, newId) => latest.current.agentTabs?.replace(oldId, newId),
    });
    try {
      await scope.begin();
      const askInScope = async (what: string, kind: AskKind, host?: string, offer?: AskOffer) => {
        const browser = scope.browser();
        const tab = scope.alias(browser.tabId);
        const site = hostOfUrl(host) ?? host ?? hostOfUrl((await browser.tab().catch(() => undefined))?.url);
        return ask(what, kind, client, signal, tab, site, offer);
      };
      // Each risky press by this client ends in one audit event, queued until the helper is there.
      const autoHook = {
        by: client,
        check: (action: PressedAction) => autoAllow.check(action),
        record: (outcome: RiskyOutcome) => latest.current.terminal?.audit(riskyAuditEvent(outcome, client)),
      };
      const ctx: ToolContext = {
        browser: scope.browser(),
        tabs: scope,
        folders,
        vision: IMAGE_TOOLS.has(call.name),
        signal,
        memo: own.memo,
        // The session's own record: it lasts as long as the client's session does.
        conversation: own,
        clientId: readClient(call.session),
        sites,
        toolGroups: settings.toolGroups,
        rawRequestSites: rawRequestSites(settings),
        resendLimits: { perSecond: settings.resendPerSecond, cap: settings.resendCap },
        pageDetail: settings.pageDetail,
        vault,
        vaultLocked,
        identity: identityNow,
        reader,
        // The user is likely in the terminal: a notification points to the notice; the call waits as long as approvals do.
        captchaNotice: captchaAsker(setCaptchaPending, client, (n) =>
          // The origin, not the tab's title: the page writes its title, and a notification looks like Palinurus speaking.
          attention(`bridge-captcha-${uid++}`, t(`${client}의 작업이 ${n.origin || '페이지'}의 보안 확인(CAPTCHA)에 막혔습니다. Palinurus 패널에서 확인해 주세요.`, `${client} is blocked by a CAPTCHA on ${n.origin || 'a page'}. See the Palinurus panel.`)),
        ),
        captchaWaitMs: ANSWER_WAIT_MS,
        confirmIdentity: identityAsker(signal, setIdentityPending, client, () => notifyIdentity(client)),
        unlockVault: vaultUnlocker(signal, setUnlockPending, client, () => notifyIdentity(client)),
        personal: personal && sessionId ? {
          sessionId,
          audit: event => {
            if (latest.current.personalId === sessionId) latest.current.terminal?.auditPersonal(event);
          },
          current: () => latest.current.personalId === sessionId,
          confirmFill: rows => waitForCard<boolean[] | null>(signal, null, answer => {
            setPersonalPending({ rows, client, id: call.id, answer });
            const hide = attention(`bridge-fill-${uid++}`, t('개인 정보를 입력할 사이트를 확인하세요.', 'Review the site requesting personal information.'));
            return () => { setPersonalPending(null); hide(); };
          }),
          ask: request => waitForCard<PersonalAnswer | null>(signal, null, answer => {
            setPersonalPending({ ...request, client, id: call.id, answer });
            const hide = attention(`bridge-personal-${uid++}`, t('사이드 패널에서 개인 정보 요청을 확인하세요.', 'Check the personal information request in the side panel.'));
            return () => { setPersonalPending(null); hide(); };
          }),
        } : undefined,
        activeSecrets: own.secrets,
        turnSecrets,
        confirmEval: expression => askInScope(expression, 'eval').then(c => c !== 'deny'),
        confirm: !confirmRiskyInForce(settings.confirmRisky, latest.current.terminal, sessionId) ? undefined : allowingConfirm(askInScope, own.allowance, undefined, autoHook),
        // A resend that can change data is always asked about (or auto-allowed), even with risky-click questions off.
        confirmResend: allowingConfirm(askInScope, own.allowance, undefined, autoHook),
        // A local file going to a page is always asked about, even with "Ask before clicking pay / buy / delete / send" off.
        confirmUpload: allowingUpload((what, host) => askInScope(what, 'upload', host).then(c => c !== 'deny'), autoHook),
        activity: work.reporter,
      };
      const out = await executeTool(call.name, call.args, ctx);
      // The user is likely in the terminal: Chrome took a folder's access back, and only they can give it again.
      if (out.error && isFolderPermissionError(out.text)) notifyFolder(client);
      patch(id, {
        status: out.declined ? 'declined' : out.error ? 'error' : 'ok',
        ms: out.ms,
        detail: out.text,
        label: out.label ?? describeCall(call.name, call.args),
        tab: scope.alias(ctx.browser.tabId),
        images: out.images?.length || undefined,
      });
      return { text: out.text, images: out.images, error: out.error, declined: out.declined };
    } catch (e) {
      patch(id, { status: 'error', detail: (e as Error).message });
      return { text: `Error: ${(e as Error).message}`, error: true };
    } finally {
      turnSecrets.clear();
      // A client's calls come one after another: the indicators stay until it has been quiet a while.
      clearTimeout(work.idle);
      work.idle = setTimeout(() => {
        void work.reporter.end();
        activities.current.delete(client);
      }, MCP_IDLE_MS);
      scope.end();
      own.current = scope.current;
      latest.current.agentTabs?.setRunning(false);
      runLock.set(false);
    }
  };
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!enabled) {
      endActivities();
      setStatus({ state: 'off' });
      return;
    }
    // A new link (turned on again, other port or token): the sessions of the old one are gone.
    for (const session of sessions.current.keys()) {
      endClient(readClient(session));
      void endPersonalSessionMasks(session);
    }
    sessions.current = new Map();
    const l = new BridgeLink({
      port,
      token,
      onStatus: setStatus,
      run: (c, s) => runRef.current(c, s),
      // A client that left takes its read state (collected text, image ids) and its session with it.
      onSessionEnd: (session) => {
        endClient(readClient(session));
        void endPersonalSessionMasks(session);
        sessions.current.delete(session);
      },
      // The bridge itself went away, and with it every client behind it.
      onDisconnect: () => {
        endActivities();
        for (const session of sessions.current.keys()) forgetClient(readClient(session));
      },
    });
    link.current = l;
    l.setTools(JSON.parse(toolsKey));
    setStatus({ state: 'waiting' });
    l.start();
    const closeCards = () => l.closeCards(waitingCards, PANEL_CLOSED);
    window.addEventListener('pagehide', closeCards);
    return () => {
      window.removeEventListener('pagehide', closeCards);
      l.stop();
      link.current = null;
    };
  }, [enabled, port, token]);

  // Folders, the site limit or the link-check setting changed: the clients get the new list.
  useEffect(() => {
    link.current?.setTools(JSON.parse(toolsKey));
  }, [toolsKey]);

  return { enabled, status, records, pending, personalPending, identityPending, unlockPending, captchaPending, port, clear: () => setRecords([]) };
}

export type BridgeState = ReturnType<typeof useBridge>;
