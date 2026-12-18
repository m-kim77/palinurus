import type { PersonalAudit } from '../lib/agent/personal-tools';
import type { AuditEvent } from '../lib/native/audit-queue';
/**
 * Side panel terminal client: connects to the Service Worker's 'terminal' runtime port,
 * relays Native Messaging helper messages, decodes base64 PTY output, and exposes React state.
 */
import type { AccountEnv } from '../lib/accounts';
import { chromeEndedSessionStore, type EndedSessionRecord, type EndedSessionStore } from '../lib/native/ended-session';
import { hasNativeMessagingPermission } from '../lib/native/permissions';
import {
  MAX_CHECK_FOLDERS,
  TERMINAL_PORT_NAME,
  isPickedPath,
  type ActivityState,
  type Conversation,
  type EffortLevel,
  type ExtToHelperMessage,
  type FolderCheck,
  type HelperHelloMessage,
  type HelperToExtMessage,
  type AttachMime,
  type LimitWindow,
  type NativeConnectionState,
  type PanelToSwMessage,
  type RunningSessionInfo,
  type SwToPanelMessage,
  type TaskStatus,
  type WorkspaceInfo,
  type PickFolderKind,
  type SessionRights,
  type WorkspaceMode,
} from '../lib/native/protocol';
import { WORKSPACE_TOOLS } from '../lib/native/workspace-tools';
import { terminalSecrets } from '../lib/bridge/terminal-secrets';
import { SessionBuffers } from './terminal-buffers';
import { MAX_ERROR_TEXT_LENGTH, describeHelperError } from './terminal-errors';
import { decodeBase64Bytes } from './terminal-helpers';
import { promptFromError, staleFoldersPrompt, withConfirmation, withoutConfirmation, type ConfirmFlags, type ProtectionPrompt } from './terminal-protection';

export {
  HELPER_INSTALL_CMD,
  agentModeUnsupportedMessage,
  agentTierLabel,
  decodeBase64Bytes,
  filterAgentsForWorkspace,
  isMacPlatform,
  statusWorkspaceLabel,
  terminalViewModeHint,
  workspaceModeHint,
  workspaceModeLabel,
  type NavigatorLike,
} from './terminal-helpers';

const MAX_PENDING_OUTPUT_CHUNKS = 512;

export { MAX_ERROR_TEXT_LENGTH, describeHelperError };


/** The helper runs this many CLI sessions at once (helper/host.go); the panel stops asking beyond it. */
export const MAX_HELPER_SESSIONS = 8;
/** Ended sessions kept as tabs (with their output) until the user closes them. */
export const MAX_ENDED_SESSIONS = 8;
/** The id of the ended session restored from storage after the panel was closed: it has no output and no helper id. */
export const RESTORED_ENDED_ID = '';
/** How long a photo request may wait for the helper. */
export const IMAGE_REQUEST_TIMEOUT_MS = 30_000;
/** How long a folder dialog may stay open: the helper closes it after 10 minutes and answers pick_timeout. */
export const PICK_REQUEST_TIMEOUT_MS = 11 * 60_000;

/** How long a folder check may wait: the helper gives up on a stale network mount after 5 seconds. */
export const CHECK_REQUEST_TIMEOUT_MS = 6_000;
const CHECK_REQUEST_PREFIX = 'chk';

/** The check_folders states of a folder that is no longer where it was stored. */
const STALE_STATES: readonly FolderCheck['state'][] = ['missing', 'not_dir', 'moved'];

/** A folder the helper's dialog returned. */
export interface PickedFolder {
  path: string;
  name: string;
}

export interface TerminalTaskInfo {
  task_id: string;
  title: string;
  status: TaskStatus;
}

export interface ExitedSessionInfo {
  session_id: string;
  workspace_id: string;
  agent: string;
  /** Absent when the session ended before this panel opened (restored from storage). */
  code?: number;
  reason?: EndedSessionRecord['reason'];
  signal?: string;
  task_id?: string;
  /** The account the session ran on, when it is known: "Resume" starts on it again. */
  account_id?: string;
}

function restoreExited(record: EndedSessionRecord, sessionId = RESTORED_ENDED_ID): ExitedSessionInfo {
  const { workspace_id, agent, reason, task_id, account_id } = record;
  return {
    session_id: sessionId, workspace_id, agent,
    ...(reason ? { reason } : {}),
    ...(task_id ? { task_id } : {}),
    ...(account_id ? { account_id } : {}),
  };
}

export interface StartSessionOptions extends ConfirmFlags {
  workspace_id: string;
  agent: string;
  cols: number;
  rows: number;
  mcp: { port: number; token: string };
  task_id?: string;
  resume?: boolean;
  rights?: SessionRights;
  /** The folders of all saved accounts: required, so no start leaves them out (`startExtras`). */
  account_folders: string[];
  profile_env?: AccountEnv;
  effort?: EffortLevel;
}

export interface TerminalSnapshot {
  connectionState: NativeConnectionState;
  connectionError?: string;
  hello?: HelperHelloMessage;
  workspaces: WorkspaceInfo[];
  workspacesLoaded: boolean;
  lastAddedWorkspaceId?: string;
  addingWorkspace?: boolean;
  starting?: boolean;
  refreshingAgents?: boolean;
  /** The latest started running session: what code written for one session reads. */
  session: RunningSessionInfo | null;
  /** Every running session, oldest first. */
  sessions: RunningSessionInfo[];
  /** Sessions that ended and still have a tab (and their output), oldest first. */
  endedSessions: ExitedSessionInfo[];
  /** The session the terminal shows, running or ended. */
  selectedSessionId: string | null;
  /** Busy while any session is busy; null when none runs. */
  activity: ActivityState | null;
  /** The task of the shown session (else of the latest one). */
  task: TerminalTaskInfo | null;
  /** The shown session when it has ended; with none running, the latest ended one. */
  exited: ExitedSessionInfo | null;
  /** Some session waits on the user (an MCP call is held). */
  browserWaiting?: boolean;
  /** The sessions that wait on the user. */
  waitingSessionIds: string[];
  /** The remaining limit windows the helper reported, by session. */
  limits: Record<string, LimitWindow[]>;
  versionMismatch?: string;
  /** The helper refused the last start until the user answers (cli-sandbox §3); nothing was started. */
  protectionPrompt?: ProtectionPrompt;
  lastError?: string;
}

export type OutputSource = 'event' | 'replay' | 'reset';

/**
 * Output of the shown session. 'reset' means: clear the terminal, then write these bytes (the whole
 * kept output of the session that is now shown, possibly empty).
 */
export type OutputListener = (bytes: Uint8Array, source: OutputSource) => void;

export interface TerminalClientOptions {
  connectPort?: () => chrome.runtime.Port;
  hasPermission?: () => Promise<boolean>;
  autoConnect?: boolean;
  endedSessionStore?: EndedSessionStore;
}

const INITIAL_SNAPSHOT: TerminalSnapshot = {
  connectionState: 'disconnected',
  workspaces: [],
  workspacesLoaded: false,
  session: null,
  sessions: [],
  endedSessions: [],
  selectedSessionId: null,
  activity: null,
  task: null,
  exited: null,
  browserWaiting: false,
  waitingSessionIds: [],
  limits: {},
};

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class TerminalClient {
  private readonly connectPort: () => chrome.runtime.Port;
  private readonly hasPermission: () => Promise<boolean>;
  private autoConnect: boolean;
  private readonly endedStore: EndedSessionStore;

  private port: chrome.runtime.Port | null = null;
  private snapshot: TerminalSnapshot = { ...INITIAL_SNAPSHOT };
  private readonly stateListeners = new Set<(snap: TerminalSnapshot) => void>();
  private readonly outputListeners = new Set<OutputListener>();
  private readonly pendingOutput: Array<{ bytes: Uint8Array; source: OutputSource }> = [];

  private autoConnectAttempted = false;

  /** Running sessions by id, oldest first. */
  private running = new Map<string, RunningSessionInfo>();
  private latestId: string | null = null;
  private selected: string | null = null;
  private ended: ExitedSessionInfo[] = [];
  private readonly tasks = new Map<string, TerminalTaskInfo>();
  private readonly waiting = new Map<string, Set<string>>();
  private limits: Record<string, LimitWindow[]> = {};
  private readonly buffers = new SessionBuffers();
  /** Sessions whose replay was requested, or that this panel started (their output has no gap). */
  private readonly replayAsked = new Set<string>();
  /**
   * Sessions whose replay was requested but has not started arriving. Live output sent before the
   * helper's replay marker is already inside the snapshot, so it is dropped to avoid writing it twice.
   */
  private readonly awaitingReplay = new Set<string>();
  /** Sessions whose replay has begun but is not finished (it comes in chunks). */
  private readonly receivingReplay = new Set<string>();
  /** True once something was written to the terminal since its last reset. */
  private terminalHasOutput = false;
  /** The ended session the next start resumes: its tab goes when the new session starts. */
  private resumeOf: string | null = null;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  /** The latest start, without any confirmation, to send again when the user confirms a refused one. */
  private lastStart: StartSessionOptions | null = null;
  private requestCounter = 0;

  private endedLoaded = false;
  private pendingWorkspaces: WorkspaceInfo[] | null = null;
  private pendingAddedWorkspaceId: string | undefined = undefined;
  private disposed = false;

  constructor(options: TerminalClientOptions = {}) {
    this.connectPort = options.connectPort ?? (() => chrome.runtime.connect({ name: TERMINAL_PORT_NAME }));
    this.hasPermission = options.hasPermission ?? hasNativeMessagingPermission;
    this.autoConnect = options.autoConnect ?? false;
    this.endedStore = options.endedSessionStore ?? chromeEndedSessionStore;
  }

  getSnapshot(): TerminalSnapshot {
    return this.snapshot;
  }

  setAutoConnect(autoConnect: boolean): void {
    this.autoConnect = autoConnect;
    if (autoConnect && !this.autoConnectAttempted && this.snapshot.connectionState === 'disconnected') {
      void this.tryAutoConnect();
    }
  }

  subscribeState(fn: (snap: TerminalSnapshot) => void): () => void {
    this.stateListeners.add(fn);
    return () => {
      this.stateListeners.delete(fn);
    };
  }

  subscribeOutput(fn: OutputListener): () => void {
    this.outputListeners.add(fn);
    if (this.pendingOutput.length > 0) {
      const queued = this.pendingOutput.splice(0, this.pendingOutput.length);
      for (const item of queued) fn(item.bytes, item.source);
    }
    return () => {
      this.outputListeners.delete(fn);
    };
  }

  attach(): void {
    if (this.disposed || this.port) return;
    let port: chrome.runtime.Port;
    try {
      port = this.connectPort();
    } catch {
      return;
    }
    this.port = port;
    port.onMessage.addListener(this.handlePortMessage);
    port.onDisconnect.addListener(this.handlePortDisconnect);
    void this.loadEndedSession();
  }

  private async loadEndedSession(): Promise<void> {
    if (this.endedLoaded) return;
    this.endedLoaded = true;
    const record = await this.endedStore.load().catch(() => null);
    if (!record || this.disposed || this.running.size > 0 || this.ended.length > 0) return;
    if (this.snapshot.workspacesLoaded && !this.snapshot.workspaces.some(w => w.workspace_id === record.workspace_id)) {
      this.forgetEnded();
      return;
    }
    this.ended = [restoreExited(record)];
    this.select(RESTORED_ENDED_ID);
    this.update({});
  }

  private forgetEnded(): void {
    void this.endedStore.clear().catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    const port = this.port;
    this.port = null;
    if (port) {
      try {
        port.onMessage.removeListener(this.handlePortMessage);
        port.onDisconnect.removeListener(this.handlePortDisconnect);
        port.disconnect();
      } catch {
        // Port may already be closed
      }
    }
    this.stateListeners.clear();
    this.outputListeners.clear();
    this.pendingOutput.length = 0;
    this.buffers.clear();
    this.rejectPending(new Error('closed'));
  }

  connect(): void {
    this.attach();
    this.post({ kind: 'connect' });
  }

  disconnect(): void {
    this.post({ kind: 'disconnect' });
  }

  requestStatus(): void {
    this.attach();
    this.post({ kind: 'status' });
  }

  listWorkspaces(): void {
    this.sendHelper({ type: 'list_workspaces' });
  }

  addWorkspace(mode: WorkspaceMode, name: string): void {
    if (this.snapshot.addingWorkspace) return;
    this.update({ addingWorkspace: true, lastAddedWorkspaceId: undefined, lastError: undefined });
    if (!this.sendHelper({ type: 'add_workspace', mode, name: name.trim() })) {
      this.update({ addingWorkspace: false, lastError: describeHelperError(undefined, 'NOT_CONNECTED') });
    }
  }

  refreshAgents(): void {
    if (this.snapshot.refreshingAgents) return;
    this.update({ refreshingAgents: true, lastError: undefined });
    const version = chrome.runtime.getManifest().version;
    if (!this.sendHelper({ type: 'refresh_agents', version })) {
      this.update({ refreshingAgents: false, lastError: describeHelperError(undefined, 'NOT_CONNECTED') });
    }
  }

  openFolder(workspaceId: string): void {
    if (!workspaceId) return;
    this.sendHelper({ type: 'open_folder', workspace_id: workspaceId });
  }

  renameWorkspace(workspaceId: string, name: string): void {
    this.sendHelper({ type: 'rename_workspace', workspace_id: workspaceId, name });
  }

  removeWorkspace(workspaceId: string, deleteData = false): void {
    this.sendHelper({ type: 'remove_workspace', workspace_id: workspaceId, ...(deleteData ? { delete_data: true as const } : {}) });
  }

  /**
   * Starts a session. A start that carries folders first asks the helper whether they are still where they were stored:
   * stale ones stop the start (nothing is sent) and go to the re-pick prompt. A check that cannot be made (a version
   * mismatch, no answer) lets the start go on, and the helper's own refusal names them then. A start the user has
   * just confirmed is not checked again: that answer stands.
   */
  startSession(opts: StartSessionOptions): void {
    if (this.snapshot.starting) return;
    if (this.sessionLimitReached()) return;
    const paths = opts.rights?.folders.map((f) => f.path) ?? [];
    if (paths.length === 0 || this.snapshot.versionMismatch || opts.confirm_unprotected || opts.confirm_partial) {
      this.sendStart(opts);
      return;
    }
    this.update({ starting: true, lastError: undefined, protectionPrompt: undefined });
    void this.checkThenStart(opts, paths);
  }

  private async checkThenStart(opts: StartSessionOptions, paths: readonly string[]): Promise<void> {
    let stale: string[] = [];
    try {
      stale = await this.staleFolderPaths(paths);
    } catch {
      // No answer: the start decides.
    }
    if (stale.length === 0) {
      this.sendStart(opts);
      return;
    }
    this.lastStart = withoutConfirmation(opts);
    this.update({ protectionPrompt: staleFoldersPrompt(stale), starting: false });
  }

  private sessionLimitReached(): boolean {
    if (this.running.size < MAX_HELPER_SESSIONS) return false;
    this.update({ lastError: describeHelperError(undefined, 'session_limit') });
    return true;
  }

  /** The stored paths, from the ones asked, that are gone, no longer folders or moved. */
  private async staleFolderPaths(paths: readonly string[]): Promise<string[]> {
    const asked = [...new Set(paths.filter(isPickedPath))];
    const checks = await this.checkFolders(asked);
    return checks.filter((c) => STALE_STATES.includes(c.state)).map((c) => c.path);
  }

  /** Asks the helper where each stored folder stands. No dialog; at most MAX_CHECK_FOLDERS paths go in one message. */
  async checkFolders(paths: readonly string[]): Promise<FolderCheck[]> {
    const results: FolderCheck[] = [];
    for (let at = 0; at < paths.length; at += MAX_CHECK_FOLDERS) {
      const chunk = paths.slice(at, at + MAX_CHECK_FOLDERS);
      results.push(
        ...(await this.request<FolderCheck[]>((requestId) => ({ type: 'check_folders', request_id: requestId, paths: chunk }), CHECK_REQUEST_PREFIX, CHECK_REQUEST_TIMEOUT_MS)),
      );
    }
    return results;
  }

  private sendStart(opts: StartSessionOptions): void {
    this.lastStart = withoutConfirmation(opts);
    this.update({ starting: true, lastError: undefined, protectionPrompt: undefined });
    const message: Extract<ExtToHelperMessage, { type: 'start' }> = {
      type: 'start',
      workspace_id: opts.workspace_id,
      agent: opts.agent,
      cols: Math.max(1, Math.min(1000, Math.round(opts.cols))),
      rows: Math.max(1, Math.min(1000, Math.round(opts.rows))),
      mcp: { port: opts.mcp.port, token: opts.mcp.token },
    };
    if (opts.task_id) message.task_id = opts.task_id;
    if (opts.resume) message.resume = true;
    if (opts.rights) message.rights = opts.rights;
    message.account_folders = [...opts.account_folders];
    if (opts.profile_env) message.profile_env = { ...opts.profile_env };
    if (opts.effort) message.effort = opts.effort;
    if (opts.confirm_unprotected) message.confirm_unprotected = true;
    if (opts.confirm_partial) message.confirm_partial = true;
    this.resumeOf = opts.resume && this.ended.some((e) => e.session_id === this.selected) ? this.selected : null;

    const workspace = this.snapshot.workspaces.find((w) => w.workspace_id === opts.workspace_id);
    if (workspace?.mode === 'assistant') {
      // The helper initializes the folder synchronously and replies only on failure.
      // The agent decides which CLI's files the folder gets (only Claude Code's are written into it).
      this.sendHelper({ type: 'init_workspace', workspace_id: workspace.workspace_id, tools: WORKSPACE_TOOLS, agent: opts.agent });
    }
    if (!this.sendHelper(message)) {
      this.update({ starting: false, lastError: describeHelperError(undefined, 'NOT_CONNECTED') });
    }
  }

  auditPersonal(event: PersonalAudit, sessionId?: string | null): void {
    const details = event.action === 'fill_personal'
      ? { field_id: event.field_id, site: event.site }
      : { labels: event.labels };
    this.audit({ type: 'audit', action: event.action, details }, sessionId);
  }

  /**
   * Sends an audit event through the service worker's queue, so it is kept while the helper is away.
   * The event is tagged with the session that caused it (`sessionId`, with its own workspace) when that
   * session runs. `null` says the caller is no terminal session (an external client): no session ids. Left out,
   * it takes the shown session, else the latest. A caller that is not running gets none rather than another's.
   */
  audit(event: AuditEvent, sessionId?: string | null): void {
    const session = sessionId === null ? undefined : sessionId !== undefined ? this.running.get(sessionId) : (this.shownRunning() ?? this.snapshot.session);
    this.attach();
    this.post({
      kind: 'audit',
      event: session ? { ...event, session_id: session.session_id, workspace_id: session.workspace_id } : event,
    });
  }

  async conversation(sessionId: string): Promise<Conversation> {
    const result = await this.request<Conversation>(
      (request_id) => ({ type: 'read_conversation', request_id, session_id: sessionId }), 'chat', 5000);
    if (result.session_id !== sessionId || !this.running.has(sessionId)) throw new Error('Session changed');
    return result;
  }

  /** Keys typed in the terminal and the menu's helper keys go to the shown session. */
  sendInput(data: string, sessionId?: string): void {
    const target = sessionId ?? this.shownRunning()?.session_id;
    if (!target || !this.running.has(target)) return;
    this.sendHelper({ type: 'input', session_id: target, data });
  }

  sendResize(cols: number, rows: number): void {
    const sessionId = this.shownRunning()?.session_id;
    if (!sessionId) return;
    const c = Math.round(cols);
    const r = Math.round(rows);
    if (c < 1 || c > 1000 || r < 1 || r > 1000) return;
    this.sendHelper({ type: 'resize', session_id: sessionId, cols: c, rows: r });
  }

  requestReplay(sessionId?: string): void {
    const id = sessionId ?? this.shownRunning()?.session_id;
    if (!id) return;
    this.replayAsked.add(id);
    this.awaitingReplay.add(id);
    this.sendHelper({ type: 'replay', session_id: id });
  }

  /** Tells the service worker which account a running session is on, so the record of its end keeps it. Nothing goes to the helper. */
  reportAccount(sessionId: string, accountId: string): void {
    if (!this.running.has(sessionId)) return;
    this.post({ kind: 'session_account', session_id: sessionId, account_id: accountId });
  }

  stopSession(sessionId = this.shownRunning()?.session_id): void {
    if (!sessionId || !this.running.has(sessionId)) return;
    this.sendHelper({ type: 'stop', session_id: sessionId });
  }

  /** Shows another session: the terminal is cleared and that session's kept output is written again. */
  selectSession(sessionId: string): void {
    if (!this.running.has(sessionId) && !this.ended.some((e) => e.session_id === sessionId)) return;
    if (this.select(sessionId)) this.update({});
  }

  /** Closes an ended session's tab and forgets its output. A running session is ended with stopSession, never closed. */
  dismissEnded(sessionId: string): void {
    if (!this.ended.some((e) => e.session_id === sessionId)) return;
    this.ended = this.ended.filter((e) => e.session_id !== sessionId);
    this.buffers.drop(sessionId);
    if (sessionId === RESTORED_ENDED_ID) this.forgetEnded();
    if (this.selected === sessionId) this.select(this.fallbackSelection());
    this.update({});
  }

  /** Saves a photo in the session's own temp folder. Resolves with the path the helper returned. */
  attachImage(sessionId: string, mime: AttachMime, dataBase64: string): Promise<string> {
    return this.request((requestId) => ({ type: 'attach_image', session_id: sessionId, request_id: requestId, mime, data_base64: dataBase64 }));
  }

  removeImage(sessionId: string, path: string): Promise<void> {
    return this.request((requestId) => ({ type: 'remove_image', session_id: sessionId, request_id: requestId, path })).then(() => undefined);
  }

  /** Opens the helper's folder dialog (the CLI needs real paths, which Chrome's picker does not give). Resolves null when the user cancels. */
  pickFolder(kind: PickFolderKind = 'project'): Promise<PickedFolder | null> {
    return this.request<PickedFolder | null>((requestId) => ({ type: 'pick_folder', request_id: requestId, kind }), 'pick', PICK_REQUEST_TIMEOUT_MS);
  }

  /** The user pressed the button the prompt offers: the refused start is sent again with that one confirmation. Never remembered. */
  confirmProtection(): void {
    const prompt = this.snapshot.protectionPrompt;
    const start = this.lastStart;
    if (!prompt || !start) return;
    this.startSession(withConfirmation(start, prompt.kind));
  }

  /** The user did not confirm: the refused start is forgotten. */
  dismissProtection(): void {
    this.lastStart = null;
    if (this.snapshot.protectionPrompt) this.update({ protectionPrompt: undefined });
  }

  clearError(): void {
    if (this.snapshot.lastError !== undefined) {
      this.update({ lastError: undefined });
    }
  }

  private request<T = string>(build: (requestId: string) => ExtToHelperMessage, prefix = 'img', timeoutMs = IMAGE_REQUEST_TIMEOUT_MS): Promise<T> {
    this.requestCounter += 1;
    const requestId = `${prefix}-${Date.now().toString(36)}-${this.requestCounter}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(describeHelperError(undefined, 'NOT_CONNECTED')));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve: resolve as (value: unknown) => void, reject, timer });
      if (!this.sendHelper(build(requestId))) {
        this.settle(requestId, (p) => p.reject(new Error(describeHelperError(undefined, 'NOT_CONNECTED'))));
      }
    });
  }

  private settle(requestId: string, act: (pending: PendingRequest) => void): boolean {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingRequests.delete(requestId);
    act(pending);
    return true;
  }

  /** Rejects the pending check_folders requests: the helper does not know the message. Whether any was pending. */
  private settleUnsupportedChecks(): boolean {
    const ids = [...this.pendingRequests.keys()].filter((id) => id.startsWith(`${CHECK_REQUEST_PREFIX}-`));
    for (const id of ids) this.settle(id, (p) => p.reject(new Error('check_folders is not supported by this helper')));
    return ids.length > 0;
  }

  private rejectPending(error: Error): void {
    for (const id of [...this.pendingRequests.keys()]) this.settle(id, (p) => p.reject(error));
  }

  private sendHelper(message: ExtToHelperMessage): boolean {
    this.attach();
    return this.post({ kind: 'helper', message });
  }

  private post(msg: PanelToSwMessage): boolean {
    if (!this.port) return false;
    try {
      this.port.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  private readonly handlePortDisconnect = (): void => {
    this.port = null;
    this.awaitingReplay.clear();
    this.receivingReplay.clear();
    this.rejectPending(new Error(describeHelperError(undefined, 'NOT_CONNECTED')));
    if (!this.disposed) {
      this.update({ connectionState: 'disconnected', starting: false, addingWorkspace: false, refreshingAgents: false });
    }
  };

  private readonly handlePortMessage = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as SwToPanelMessage;
    if (msg.kind === 'status') {
      this.handleStatusMessage(msg);
    } else if (msg.kind === 'helper') {
      this.handleHelperMessage(msg.message);
    }
  };

  private handleStatusMessage(msg: Extract<SwToPanelMessage, { kind: 'status' }>): void {
    const prevHello = this.snapshot.hello;
    const list = msg.sessions ?? (msg.session ? [msg.session] : []);
    const gained = list.some((s) => !this.running.has(s.session_id));

    if (msg.state !== 'connected') {
      this.pendingWorkspaces = null;
      this.pendingAddedWorkspaceId = undefined;
    }
    this.reconcile(list, msg.session?.session_id, msg.ended);
    const nextHello = msg.state === 'connected' ? (msg.hello ? this.takeSecrets(msg.hello) : prevHello) : undefined;

    this.update({
      connectionState: msg.state,
      connectionError: msg.error,
      hello: nextHello,
      ...(gained || msg.state !== 'connected' ? { starting: false } : {}),
      ...(msg.state !== 'connected' ? {
        workspaces: [], workspacesLoaded: false, lastAddedWorkspaceId: undefined, versionMismatch: undefined,
        addingWorkspace: false, refreshingAgents: false,
      } : {}),
    });

    if (msg.state === 'disconnected' && this.autoConnect && !this.autoConnectAttempted) {
      void this.tryAutoConnect();
    }

    if (nextHello && !this.snapshot.workspacesLoaded) {
      this.listWorkspaces();
    }

    if (list.length > 0) this.forgetEnded();
  }

  /**
   * Brings the running sessions in line with the helper's list: new ones are added (and their output asked for),
   * ones that are gone leave without an exit message (the helper went away) and the stored ended record, if any,
   * becomes an ended tab.
   */
  private reconcile(list: readonly RunningSessionInfo[], latest: string | undefined, ended?: EndedSessionRecord): void {
    const next = new Map<string, RunningSessionInfo>();
    for (const info of list) {
      const prev = this.running.get(info.session_id);
      next.set(info.session_id, { ...info, activity: info.activity ?? prev?.activity ?? 'busy' });
    }
    const gone = [...this.running.values()].filter((s) => !next.has(s.session_id));
    this.running = next;
    for (const s of gone) this.forgetRunning(s.session_id);
    if (ended) {
      const match = gone.find((s) => s.workspace_id === ended.workspace_id && s.agent === ended.agent);
      if (match) this.addEnded(restoreExited(ended, match.session_id));
      else if (next.size === 0 && !this.ended.some((e) => e.session_id === RESTORED_ENDED_ID)) this.addEnded(restoreExited(ended));
    }
    for (const info of next.values()) {
      if (info.task_id && info.task_title !== undefined && info.task_status) {
        this.tasks.set(info.session_id, { task_id: info.task_id, title: info.task_title, status: info.task_status });
      } else if (this.tasks.get(info.session_id) && info.task_id && this.tasks.get(info.session_id)?.task_id !== info.task_id) {
        this.tasks.delete(info.session_id);
      }
    }
    this.latestId = latest && next.has(latest) ? latest : ([...next.keys()].pop() ?? null);
    if (this.selected === null || !this.isKnown(this.selected)) this.select(this.fallbackSelection());
    for (const id of next.keys()) {
      if (!this.replayAsked.has(id)) this.requestReplay(id);
    }
  }

  /**
   * Keeps the proof secrets a hello lists (a panel that opened after the sessions started learns them
   * here) and returns the hello without them, for the snapshot the UI sees.
   */
  private takeSecrets(hello: HelperHelloMessage): HelperHelloMessage {
    const { session_secrets: secrets, ...rest } = hello;
    for (const [id, secret] of Object.entries(secrets ?? {})) {
      if (this.running.has(id)) terminalSecrets.set(id, secret);
    }
    return rest;
  }

  private isKnown(id: string): boolean {
    return this.running.has(id) || this.ended.some((e) => e.session_id === id);
  }

  /** What to show when the shown session is gone: the latest running one, else the latest ended one. */
  private fallbackSelection(): string | null {
    return this.latestId ?? this.ended[this.ended.length - 1]?.session_id ?? null;
  }

  /** The shown session when it is running. */
  private shownRunning(): RunningSessionInfo | undefined {
    return this.selected !== null ? this.running.get(this.selected) : undefined;
  }

  /** Makes `id` the shown session and rewrites the terminal. Returns true when the shown session changed. */
  private select(id: string | null): boolean {
    if (this.selected === id) return false;
    this.selected = id;
    const bytes = id === null ? new Uint8Array(0) : this.buffers.read(id);
    // A terminal that shows nothing needs no reset to show nothing.
    if (this.terminalHasOutput || bytes.length > 0) this.emitOutput(bytes, 'reset');
    return true;
  }

  private addEnded(info: ExitedSessionInfo): void {
    const rest = this.ended.filter((e) => e.session_id !== info.session_id);
    let next = [...rest, info];
    while (next.length > MAX_ENDED_SESSIONS) {
      const dropAt = next.findIndex((e) => e.session_id !== this.selected && e.session_id !== info.session_id);
      if (dropAt < 0) break;
      this.buffers.drop(next[dropAt]!.session_id);
      next = next.filter((_, n) => n !== dropAt);
    }
    this.ended = next;
  }

  /** Forgets what is kept for a session that is no longer running; its output stays for its ended tab. */
  private forgetRunning(sessionId: string): void {
    terminalSecrets.forget(sessionId);
    this.tasks.delete(sessionId);
    this.waiting.delete(sessionId);
    this.awaitingReplay.delete(sessionId);
    this.receivingReplay.delete(sessionId);
    this.replayAsked.delete(sessionId);
    if (sessionId in this.limits) {
      const { [sessionId]: _gone, ...rest } = this.limits;
      this.limits = rest;
    }
  }

  private handleHelperMessage(msg: HelperToExtMessage): void {
    switch (msg.type) {
      case 'hello':
        return this.onHello(msg);
      case 'workspaces':
        return this.onWorkspaces(msg);
      case 'workspace_add_cancelled':
        return this.update({ addingWorkspace: false });
      case 'started':
        return this.onStarted(msg);
      case 'event':
        return this.onEvent(msg);
      case 'replay':
        return this.onReplay(msg);
      case 'activity':
        return this.onActivity(msg);
      case 'task_changed':
        return this.onTaskChanged(msg);
      case 'exit':
        return this.onExit(msg);
      case 'error':
        return this.onError(msg);
      case 'browser_waiting':
        return this.onBrowserWaiting(msg);
      case 'browser_resumed':
        return this.onBrowserResumed(msg);
      case 'limits':
        return this.onLimits(msg);
      case 'image_attached':
        this.settle(msg.request_id, (p) => p.resolve(msg.path));
        return;
      case 'image_removed':
        this.settle(msg.request_id, (p) => p.resolve(''));
        return;
      case 'folder_picked':
        if (msg.request_id) this.settle(msg.request_id, (p) => p.resolve({ path: msg.path, name: msg.name }));
        return;
      case 'folder_pick_cancelled':
        if (msg.request_id) this.settle(msg.request_id, (p) => p.resolve(null));
        return;
      case 'conversation':
        this.settle(msg.request_id, (p) => p.resolve(msg));
        return;
      case 'folders_checked':
        this.settle(msg.request_id, (p) => p.resolve(msg.results));
        return;
    }
  }

  private onHello(msg: Extract<HelperToExtMessage, { type: 'hello' }>): void {
    const list = msg.sessions ?? (msg.session ? [msg.session] : []);
    this.reconcile(list, msg.session?.session_id);
    const hello = this.takeSecrets(msg);
    this.update({
      connectionState: 'connected',
      connectionError: undefined,
      refreshingAgents: false,
      hello,
      ...(list.length > 0 ? { starting: false } : {}),
    });
    if (list.length > 0) this.forgetEnded();
    this.listWorkspaces();
  }

  private onWorkspaces(msg: Extract<HelperToExtMessage, { type: 'workspaces' }>): void {
    const isFirstPage = msg.seq === undefined || msg.seq === 0 || this.pendingWorkspaces === null;
    const acc = isFirstPage ? [...msg.workspaces] : [...this.pendingWorkspaces!, ...msg.workspaces];
    const addedId = msg.workspace_id ?? (isFirstPage ? undefined : this.pendingAddedWorkspaceId);
    if (msg.done === false) {
      this.pendingWorkspaces = acc;
      this.pendingAddedWorkspaceId = addedId;
      return;
    }
    this.pendingWorkspaces = null;
    this.pendingAddedWorkspaceId = undefined;
    const seen = new Set<string>();
    const merged = acc.filter((w) => {
      if (seen.has(w.workspace_id)) return false;
      seen.add(w.workspace_id);
      return true;
    });
    const gone = this.ended.filter((e) => !merged.some((w) => w.workspace_id === e.workspace_id));
    for (const e of gone) this.ended = this.ended.filter((x) => x.session_id !== e.session_id);
    for (const e of gone) this.buffers.drop(e.session_id);
    if (gone.length > 0) {
      this.forgetEnded();
      if (this.selected !== null && !this.isKnown(this.selected)) this.select(this.fallbackSelection());
    }
    this.update({
      workspaces: merged,
      workspacesLoaded: true,
      ...(addedId !== undefined ? { lastAddedWorkspaceId: addedId, addingWorkspace: false } : {}),
    });
  }

  private onStarted(msg: Extract<HelperToExtMessage, { type: 'started' }>): void {
    const id = msg.session_id;
    const userStarted = !!this.snapshot.starting;
    this.forgetEnded();
    this.forgetRunning(id);
    terminalSecrets.set(id, msg.session_secret);
    this.buffers.drop(id);
    this.replayAsked.add(id);
    this.running = new Map([...this.running, [id, {
      session_id: id,
      workspace_id: msg.workspace_id,
      agent: msg.agent,
      activity: 'busy',
      ...(msg.protection ? { protection: msg.protection } : {}),
    }]]);
    this.latestId = id;
    if (this.resumeOf !== null) {
      const resumed = this.resumeOf;
      this.resumeOf = null;
      this.ended = this.ended.filter((e) => e.session_id !== resumed);
      this.buffers.drop(resumed);
    }
    if (userStarted || this.selected === null || !this.isKnown(this.selected)) this.select(id);
    this.lastStart = null;
    this.update({ starting: false, protectionPrompt: undefined });
  }

  private onEvent(msg: Extract<HelperToExtMessage, { type: 'event' }>): void {
    if (msg.event !== 'pty_output') return;
    // Output of a session this panel does not know never reaches the terminal.
    if (!this.running.has(msg.session_id)) return;
    if (this.awaitingReplay.has(msg.session_id)) return;
    const bytes = decodeBase64Bytes(msg.data);
    this.buffers.append(msg.session_id, bytes);
    if (msg.session_id === this.selected) this.emitOutput(bytes, 'event');
  }

  private onReplay(msg: Extract<HelperToExtMessage, { type: 'replay' }>): void {
    const id = msg.session_id;
    if (!this.running.has(id)) return;
    const bytes = decodeBase64Bytes(msg.data);
    const first = !this.receivingReplay.has(id);
    const hadOutput = this.buffers.size(id) > 0;
    this.awaitingReplay.delete(id);
    if (first) this.buffers.replace(id, bytes);
    else this.buffers.append(id, bytes);
    if (msg.done === false) this.receivingReplay.add(id);
    else this.receivingReplay.delete(id);
    if (id !== this.selected) return;
    // A replay that starts over what was shown replaces it; the first one into an empty terminal just writes.
    this.emitOutput(bytes, first && hadOutput ? 'reset' : 'replay');
  }

  private onActivity(msg: Extract<HelperToExtMessage, { type: 'activity' }>): void {
    const info = this.running.get(msg.session_id);
    if (!info) return;
    this.running = new Map([...this.running, [msg.session_id, { ...info, activity: msg.state }]]);
    this.update({});
  }

  private onTaskChanged(msg: Extract<HelperToExtMessage, { type: 'task_changed' }>): void {
    const id = msg.session_id ?? this.shownRunning()?.session_id ?? this.latestId;
    const info = id ? this.running.get(id) : undefined;
    if (!id || !info) return;
    this.tasks.set(id, { task_id: msg.task_id, title: msg.title, status: msg.status });
    this.running = new Map([...this.running, [id, { ...info, task_id: msg.task_id }]]);
    this.update({});
  }

  private onExit(msg: Extract<HelperToExtMessage, { type: 'exit' }>): void {
    const prev = this.running.get(msg.session_id);
    if (!prev) return;
    const taskId = this.tasks.get(msg.session_id)?.task_id ?? prev.task_id;
    const exited: ExitedSessionInfo = {
      session_id: msg.session_id,
      workspace_id: prev.workspace_id,
      agent: prev.agent,
      code: msg.code,
      ...(msg.user_stopped ? { reason: 'user_stopped' as const } : {}),
      ...(msg.signal ? { signal: msg.signal } : {}),
      ...(taskId ? { task_id: taskId } : {}),
      ...(prev.account_id ? { account_id: prev.account_id } : {}),
    };
    this.running = new Map([...this.running].filter(([id]) => id !== msg.session_id));
    this.forgetRunning(msg.session_id);
    if (this.latestId === msg.session_id) this.latestId = [...this.running.keys()].pop() ?? null;
    this.addEnded(exited);
    this.update({});
  }

  private onError(msg: Extract<HelperToExtMessage, { type: 'error' }>): void {
    if (msg.request_id !== undefined) {
      const text = msg.reason || describeHelperError(msg.message, msg.code, msg.setting_key);
      if (this.settle(msg.request_id, (p) => p.reject(new Error(text)))) return;
    }
    // A same-version helper that predates check_folders answers unknown_message with no request id:
    // the check is skipped, and the start's own refusal covers stale paths.
    if (msg.code === 'unknown_message' && msg.request_id === undefined && this.settleUnsupportedChecks()) return;
    if (msg.code === 'version_mismatch') {
      this.update({ versionMismatch: describeHelperError(msg.message, msg.code) });
      return;
    }
    if (msg.session_id) this.awaitingReplay.delete(msg.session_id);
    const prompt = !msg.session_id && this.lastStart ? promptFromError(msg) : null;
    if (prompt) {
      // Refused until the user answers: the status and its reasons are shown, nothing was started.
      this.update({ protectionPrompt: prompt, lastError: undefined, starting: false });
      return;
    }
    this.update({
      lastError: describeHelperError(msg.message, msg.code, msg.setting_key),
      ...(!msg.session_id ? { starting: false, addingWorkspace: false, refreshingAgents: false } : {}),
    });
  }

  /** The session a message without a session id belongs to: the shown one, else the latest. */
  private owner(sessionId: string | undefined): string | undefined {
    return sessionId ?? this.shownRunning()?.session_id ?? this.latestId ?? undefined;
  }

  private onBrowserWaiting(msg: Extract<HelperToExtMessage, { type: 'browser_waiting' }>): void {
    const id = this.owner(msg.session_id);
    if (!id || !this.running.has(id)) return;
    const held = this.waiting.get(id);
    if (held?.has(msg.request_id)) return;
    this.waiting.set(id, new Set([...(held ?? []), msg.request_id]));
    this.update({});
  }

  private onBrowserResumed(msg: Extract<HelperToExtMessage, { type: 'browser_resumed' }>): void {
    const id = this.owner(msg.session_id);
    const held = id ? this.waiting.get(id) : undefined;
    if (!id || !held?.has(msg.request_id)) return;
    const rest = new Set([...held].filter((r) => r !== msg.request_id));
    if (rest.size > 0) this.waiting.set(id, rest);
    else this.waiting.delete(id);
    this.update({});
  }

  private onLimits(msg: Extract<HelperToExtMessage, { type: 'limits' }>): void {
    if (!this.running.has(msg.session_id)) return;
    const { [msg.session_id]: _old, ...rest } = this.limits;
    this.limits = msg.windows.length > 0 ? { ...rest, [msg.session_id]: msg.windows } : rest;
    this.update({});
  }

  private emitOutput(bytes: Uint8Array, source: OutputSource): void {
    this.terminalHasOutput = source === 'reset' ? bytes.length > 0 : true;
    if (this.outputListeners.size === 0) {
      // Whatever came before a reset is no longer wanted.
      if (source === 'reset') this.pendingOutput.length = 0;
      if (this.pendingOutput.length >= MAX_PENDING_OUTPUT_CHUNKS) {
        this.pendingOutput.shift();
      }
      this.pendingOutput.push({ bytes, source });
      return;
    }
    for (const fn of this.outputListeners) fn(bytes, source);
  }

  private async tryAutoConnect(): Promise<void> {
    this.autoConnectAttempted = true;
    const granted = await this.hasPermission().catch(() => false);
    if (!this.disposed && granted && this.snapshot.connectionState === 'disconnected') {
      this.connect();
    }
  }

  /** The fields that follow from the sessions, so no message handler has to keep them in step. */
  private derived(): Pick<TerminalSnapshot, 'session' | 'sessions' | 'endedSessions' | 'selectedSessionId' | 'activity' | 'task' | 'exited' | 'browserWaiting' | 'waitingSessionIds' | 'limits'> {
    const sessions = [...this.running.values()];
    const latest = this.latestId ? this.running.get(this.latestId) ?? null : null;
    const shown = this.shownRunning() ?? latest;
    const shownEnded = this.ended.find((e) => e.session_id === this.selected);
    const waitingSessionIds = [...this.waiting.keys()];
    return {
      session: latest,
      sessions,
      endedSessions: this.ended,
      selectedSessionId: this.selected,
      activity: sessions.length === 0 ? null : sessions.some((s) => (s.activity ?? 'busy') === 'busy') ? 'busy' : 'idle',
      task: shown ? this.tasks.get(shown.session_id) ?? null : null,
      exited: shownEnded ?? (sessions.length === 0 ? this.ended[this.ended.length - 1] ?? null : null),
      browserWaiting: waitingSessionIds.length > 0,
      waitingSessionIds,
      limits: this.limits,
    };
  }

  private update(patch: Partial<TerminalSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch, ...this.derived() };
    for (const fn of this.stateListeners) fn(this.snapshot);
  }
}
