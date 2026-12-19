/**
 * Service Worker Native Messaging host manager.
 *
 * Owns the chrome.runtime.connectNative('com.palinurus.helper') connection, validates every
 * message in both directions, relays to open panel 'terminal' ports, drops pty_output events
 * when no panel is attached, drives the unified toolbar badge and closed-panel notifications,
 * and wipes session-only values when a terminal session ends.
 */
import type { BadgeController } from '../badge';
import type { NotificationController } from './notifications';
import { enqueueAudit, flushAuditQueue, type AuditEvent } from './audit-queue';
import {
  NATIVE_HOST_NAME,
  hasNativeMessagingPermission,
  isNativeMessagingPermissionEvent,
} from './permissions';
import {
  parseExtMessage,
  parseHelperMessage,
  parsePanelMessage,
  type ExtToHelperMessage,
  type HelperHelloMessage,
  type HelperToExtMessage,
  type NativeConnectionState,
  type RunningSessionInfo,
  type SwToPanelMessage,
} from './protocol';
import { chromeEndedSessionStore, type EndedSessionRecord } from './ended-session';
import { clearSessionValues } from './session-values';

interface SessionWaits {
  browser: Set<string>;
  /** task_id -> what the task waits for. */
  tasks: Map<string, 'approval' | 'input'>;
}

const NOT_INSTALLED_RE = /not found|forbidden|not allowed|cannot find/i;

export interface NativeHostManagerOptions {
  badge: BadgeController;
  notifications: NotificationController;
  baseReconnectMs?: number;
  maxReconnectMs?: number;
  maxReconnectAttempts?: number;
}

export interface NativeHostStatus {
  state: NativeConnectionState;
  error?: string;
  hello?: HelperHelloMessage;
  /** The helper's current session: the latest started, while it runs. */
  session: RunningSessionInfo | null;
  /** Every running session, oldest first. */
  sessions: RunningSessionInfo[];
}

export class NativeHostManager {
  private readonly badge: BadgeController;
  private readonly notifications: NotificationController;
  private readonly baseReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly maxReconnectAttempts: number;

  private nativePort: chrome.runtime.Port | null = null;
  private readonly panelPorts = new Set<chrome.runtime.Port>();
  /** The panel that asked for each session's replay: its chunks go there and nowhere else. */
  private readonly replayRequesters = new Map<string, chrome.runtime.Port>();
  /**
   * The panel behind each pending pick_folder, by the request id the helper sees. The answer carries an
   * absolute path, so it goes to that panel only. `anonymous` marks an id made here for a request that had
   * none; it is removed again before the answer reaches the panel.
   */
  private readonly pickRequests = new Map<string, { port: chrome.runtime.Port; anonymous: boolean }>();
  private pickSeq = 0;
  /**
   * The panel behind each pending attach_image, by request id. The answer carries the photo's temp path,
   * so it goes to that panel only. Ids are shared with pickRequests: an error carries only the id, so one
   * id may not be pending in both.
   */
  private readonly attachRequests = new Map<string, chrome.runtime.Port>();
  /** The last `limits` of each running session, so a panel opened later still shows them. */
  private readonly limitsBySession = new Map<string, Extract<HelperToExtMessage, { type: 'limits' }>>();

  private state: NativeConnectionState = 'disconnected';
  private lastErrorMessage: string | undefined;
  private hello: HelperHelloMessage | undefined;
  private session: RunningSessionInfo | null = null;
  /** Every running session by id, in start order. `session` is one of them. */
  private sessions = new Map<string, RunningSessionInfo>();
  /** What each session waits on, so its exit clears only its own. Unattributed waits go under ''. */
  private readonly waits = new Map<string, SessionWaits>();

  private intentionalDisconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connectInFlight: Promise<boolean> | null = null;

  constructor(options: NativeHostManagerOptions) {
    this.badge = options.badge;
    this.notifications = options.notifications;
    this.baseReconnectMs = options.baseReconnectMs ?? 1000;
    this.maxReconnectMs = options.maxReconnectMs ?? 30_000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 5;
  }

  hasPanelPorts(): boolean {
    return this.panelPorts.size > 0;
  }

  getStatus(): NativeHostStatus {
    const out: NativeHostStatus = {
      state: this.state,
      session: this.session ? { ...this.session } : null,
      sessions: [...this.sessions.values()].map((s) => ({ ...s })),
    };
    if (this.lastErrorMessage) out.error = this.lastErrorMessage;
    if (this.hello) out.hello = this.hello;
    return out;
  }

  /** Connects to the native helper if nativeMessaging permission is granted. */
  connect(isReconnect = false): Promise<boolean> {
    if (this.nativePort) return Promise.resolve(true);
    if (!isReconnect) this.reconnectAttempt = 0;
    if (this.connectInFlight) return this.connectInFlight;
    this.connectInFlight = this.connectImpl().finally(() => {
      this.connectInFlight = null;
    });
    return this.connectInFlight;
  }

  private async connectImpl(): Promise<boolean> {
    this.clearReconnectTimer();
    this.intentionalDisconnect = false;

    const granted = await hasNativeMessagingPermission();
    if (this.intentionalDisconnect) return false;
    if (!granted) {
      this.state = 'disconnected';
      this.lastErrorMessage = 'nativeMessaging permission is not granted.';
      this.broadcastStatus();
      return false;
    }

    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      this.state = 'disconnected';
      this.lastErrorMessage = err instanceof Error ? err.message : String(err);
      this.broadcastStatus();
      return false;
    }

    this.nativePort = port;
    this.state = 'connected';
    this.lastErrorMessage = undefined;

    port.onMessage.addListener((raw) => this.handleHelperRaw(raw));
    port.onDisconnect.addListener(() => this.handleNativeDisconnect(port));

    this.broadcastStatus();
    const version = chrome.runtime.getManifest?.().version ?? '0.0.0';
    this.sendToHelper({ type: 'hello', version });
    void this.flushAudit();
    return true;
  }

  /** Queues an audit event and sends it now if the helper is connected; otherwise it waits for the next connection. */
  async recordAudit(event: AuditEvent): Promise<void> {
    await enqueueAudit(event);
    await this.flushAudit();
  }

  private async flushAudit(): Promise<void> {
    if (!this.nativePort) return;
    await flushAuditQueue((event) => this.sendToHelper(event)).catch(() => 0);
  }

  /** Intentionally disconnects from the native helper and cancels any pending reconnects. */
  async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    this.clearReconnectTimer();
    const port = this.nativePort;
    const ended = this.rememberEnded(this.session);
    this.nativePort = null;
    this.hello = undefined;
    this.session = null;
    this.sessions.clear();
    this.waits.clear();
    this.replayRequesters.clear();
    this.pickRequests.clear();
    this.attachRequests.clear();
    this.limitsBySession.clear();
    this.state = 'disconnected';
    this.lastErrorMessage = undefined;
    this.reconnectAttempt = 0;

    if (port) {
      try {
        port.disconnect();
      } catch {
        // Port may already be closed
      }
    }

    this.badge.clearTerminalState();
    this.broadcastStatus(ended);
    await this.notifications.clearAllWaiting();
    await clearSessionValues().catch(() => {});
  }

  async handlePermissionAdded(perms: chrome.permissions.Permissions): Promise<void> {
    if (!isNativeMessagingPermissionEvent(perms)) return;
    await this.connect();
  }

  async handlePermissionRemoved(perms: chrome.permissions.Permissions): Promise<void> {
    if (!isNativeMessagingPermissionEvent(perms)) return;
    await this.disconnect();
  }

  /** Attaches a side panel 'terminal' runtime port for bidirectional relay. */
  attachPanelPort(port: chrome.runtime.Port): void {
    this.panelPorts.add(port);
    void this.notifications.clearAllWaiting();
    this.postToPanel(port, this.buildStatusMessage());
    for (const limits of this.limitsBySession.values()) this.postToPanel(port, { kind: 'helper', message: limits });

    port.onMessage.addListener((raw) => {
      const msg = parsePanelMessage(raw);
      if (!msg) return;
      switch (msg.kind) {
        case 'connect':
          void this.connect();
          break;
        case 'disconnect':
          void this.disconnect();
          break;
        case 'status':
          this.postToPanel(port, this.buildStatusMessage());
          break;
        case 'audit':
          void this.recordAudit(msg.event);
          break;
        case 'session_account':
          // Only a session this worker knows takes an account; the record of its end then carries it.
          this.updateSession(msg.session_id, { account_id: msg.account_id });
          break;
        case 'helper': {
          if (msg.message.type === 'pick_folder' || msg.message.type === 'check_folders' || msg.message.type === 'read_conversation') {
            this.sendPick(port, msg.message);
            break;
          }
          if (msg.message.type === 'attach_image' || msg.message.type === 'remove_image') {
            this.sendAttach(port, msg.message);
            break;
          }
          if (msg.message.type === 'replay') this.replayRequesters.set(msg.message.session_id, port);
          const sent = this.sendToHelper(msg.message);
          if (!sent) {
            this.postToPanel(port, {
              kind: 'helper',
              message: {
                type: 'error',
                code: 'NOT_CONNECTED',
                message: 'Native helper is not connected.',
              },
            });
          }
          break;
        }
      }
    });

    port.onDisconnect.addListener(() => {
      // Closing the panel keeps the native helper, CLI session, and session values alive.
      this.panelPorts.delete(port);
      this.dropReplayRequests(port);
      this.dropPickRequests(port);
      this.dropAttachRequests(port);
    });
  }

  private dropAttachRequests(port: chrome.runtime.Port): void {
    for (const [id, requester] of this.attachRequests) {
      if (requester === port) this.attachRequests.delete(id);
    }
  }

  /** Remembers which panel asked, then sends. A request id already pending (for a photo or a folder), from any panel, is refused. */
  private sendAttach(port: chrome.runtime.Port, message: Extract<ExtToHelperMessage, { type: 'attach_image' | 'remove_image' }>): void {
    const id = message.request_id;
    const fail = (code: string, text: string): void => {
      this.postToPanel(port, { kind: 'helper', message: { type: 'error', code, message: text, request_id: id } });
    };
    if (this.attachRequests.has(id) || this.pickRequests.has(id)) {
      fail('attach_request_pending', 'A request with this id is already waiting.');
      return;
    }
    this.attachRequests.set(id, port);
    if (!this.sendToHelper(message)) {
      this.attachRequests.delete(id);
      fail('NOT_CONNECTED', 'Native helper is not connected.');
    }
  }

  /** An answer to attach_image or remove_image goes to the panel that asked and is never broadcast; an unknown id is dropped. */
  private relayAttachAnswer(msg: Extract<HelperToExtMessage, { type: 'image_attached' | 'image_removed' | 'error' }>): void {
    const id = msg.request_id;
    const requester = id === undefined ? undefined : this.attachRequests.get(id);
    if (id === undefined || !requester) return;
    this.attachRequests.delete(id);
    if (this.panelPorts.has(requester)) this.postToPanel(requester, { kind: 'helper', message: msg });
  }

  private dropPickRequests(port: chrome.runtime.Port): void {
    for (const [id, pending] of this.pickRequests) {
      if (pending.port === port) this.pickRequests.delete(id);
    }
  }

  /** Remembers which panel asked (a folder path answer goes to it only), then sends. A request id that is already pending, from any panel, is refused. */
  private sendPick(port: chrome.runtime.Port, message: Extract<ExtToHelperMessage, { type: 'pick_folder' | 'check_folders' | 'read_conversation' }>): void {
    const asked = message.request_id;
    const fail = (code: string, text: string): void => {
      this.postToPanel(port, {
        kind: 'helper',
        message: { type: 'error', code, message: text, ...(asked !== undefined ? { request_id: asked } : {}) },
      });
    };
    if (asked !== undefined && (this.pickRequests.has(asked) || this.attachRequests.has(asked))) {
      fail('pick_request_pending', 'A folder request with this id is already waiting.');
      return;
    }
    let id = asked;
    while (id === undefined || (asked === undefined && (this.pickRequests.has(id) || this.attachRequests.has(id)))) id = `sw-${++this.pickSeq}`;
    this.pickRequests.set(id, { port, anonymous: asked === undefined });
    if (!this.sendToHelper({ ...message, request_id: id })) {
      this.pickRequests.delete(id);
      fail('NOT_CONNECTED', 'Native helper is not connected.');
    }
  }

  /** An answer containing private paths or session text goes to the panel that asked and is never broadcast; an unknown id is dropped. */
  private relayPickAnswer(msg: Extract<HelperToExtMessage, { type: 'folder_picked' | 'folder_pick_cancelled' | 'folders_checked' | 'conversation' | 'error' }>): void {
    const id = msg.request_id;
    const pending = id === undefined ? undefined : this.pickRequests.get(id);
    if (id === undefined || !pending) return;
    this.pickRequests.delete(id);
    const answer = { ...msg };
    if (pending.anonymous) delete answer.request_id;
    if (this.panelPorts.has(pending.port)) this.postToPanel(pending.port, { kind: 'helper', message: answer });
  }

  private dropReplayRequests(port: chrome.runtime.Port): void {
    for (const [sessionId, requester] of this.replayRequesters) {
      if (requester === port) this.replayRequesters.delete(sessionId);
    }
  }

  /** A replay chunk goes only to the panel that asked; the request ends with the last chunk, or when that panel is gone. */
  private relayReplay(msg: Extract<HelperToExtMessage, { type: 'replay' }>): void {
    const requester = this.replayRequesters.get(msg.session_id);
    if (msg.done) this.replayRequesters.delete(msg.session_id);
    if (requester && this.panelPorts.has(requester)) this.postToPanel(requester, { kind: 'helper', message: msg });
  }

  /** The ended-session record behind "Resume": saved here so it exists even when no panel was open at the exit. */
  private rememberEnded(session: RunningSessionInfo | null, reason?: EndedSessionRecord['reason']): EndedSessionRecord | undefined {
    if (!session?.workspace_id || !session.agent) return;
    const record: EndedSessionRecord = {
      workspace_id: session.workspace_id, agent: session.agent, ended_at: new Date().toISOString(),
      ...(reason ? { reason } : {}),
      ...(session.task_id ? { task_id: session.task_id } : {}),
      ...(session.account_id ? { account_id: session.account_id } : {}),
    };
    void chromeEndedSessionStore.save(record).catch(() => {});
    return record;
  }

  /** Validates and sends an Extension -> Helper message over the native port. */
  sendToHelper(raw: ExtToHelperMessage): boolean {
    if (!this.nativePort) return false;
    const valid = parseExtMessage(raw);
    if (!valid) return false;
    try {
      this.nativePort.postMessage(valid);
      return true;
    } catch {
      return false;
    }
  }

  private handleHelperRaw(raw: unknown): void {
    const msg = parseHelperMessage(raw);
    if (!msg) {
      console.warn('[palinurus] dropped invalid message from native helper');
      return;
    }
    this.reconnectAttempt = 0;
    this.handleHelperMessage(msg);
  }

  private handleHelperMessage(msg: HelperToExtMessage): void {
    switch (msg.type) {
      case 'hello': {
        const before = [...this.sessions.keys()];
        // The helper does not know accounts: the ones the panel reported stay with their sessions.
        const accounts = new Map([...this.sessions.values()].flatMap((s) => (s.account_id ? [[s.session_id, s.account_id] as const] : [])));
        const withAccount = (s: RunningSessionInfo): RunningSessionInfo => {
          const account_id = accounts.get(s.session_id);
          return account_id ? { ...s, account_id } : { ...s };
        };
        this.hello = msg;
        this.session = msg.session ? withAccount(msg.session) : null;
        // A helper that runs one session at a time sends no list; its one session is the list.
        this.sessions = new Map((msg.sessions ?? (msg.session ? [msg.session] : [])).map((s) => [s.session_id, withAccount(s)]));
        if (this.session) this.sessions.set(this.session.session_id, this.session);
        for (const id of [...this.waits.keys()]) if (id && !this.sessions.has(id)) this.endWaits(id);
        for (const id of [...this.limitsBySession.keys()]) if (!this.sessions.has(id)) this.limitsBySession.delete(id);
        if (this.sessions.size === 0) this.waits.clear();
        if (this.sessions.size > 0) {
          // A session that is gone loses its own values; the ones still running keep theirs.
          for (const id of before) if (!this.sessions.has(id)) void clearSessionValues(id).catch(() => {});
          this.badge.setTerminalActivity(this.combinedActivity());
        } else {
          void clearSessionValues().catch(() => {});
          this.badge.clearTerminalState();
        }
        this.broadcastStatus();
        this.broadcastHelper(msg);
        return;
      }

      case 'started':
        // A panel that opens later learns this session's proof secret from the cached hello (memory only).
        if (msg.session_secret && this.hello) this.hello = { ...this.hello, session_secrets: { ...this.hello.session_secrets, [msg.session_id]: msg.session_secret } };
        // With sessions running, only anything left under this id goes; the others keep their values.
        // With none known (the worker restarted), whatever is stored is an orphan.
        void clearSessionValues(this.sessions.size > 0 ? msg.session_id : undefined).catch(() => {});
        this.session = {
          session_id: msg.session_id,
          workspace_id: msg.workspace_id,
          agent: msg.agent,
          activity: 'busy',
          ...(msg.protection ? { protection: msg.protection } : {}),
        };
        this.sessions.set(msg.session_id, this.session);
        this.badge.setTerminalActivity('busy');
        this.broadcastHelper(msg);
        return;

      case 'activity':
        this.updateSession(msg.session_id, { activity: msg.state });
        this.badge.setTerminalActivity(this.sessions.has(msg.session_id) ? this.combinedActivity() : msg.state);
        this.broadcastHelper(msg);
        return;

      case 'browser_waiting':
        this.waitsOf(msg.session_id).browser.add(msg.request_id);
        this.badge.setBrowserWaiting(msg.request_id, true);
        void this.notifications.notifyWaiting('browser', msg.request_id, { tool: msg.tool });
        this.broadcastHelper(msg);
        return;

      case 'browser_resumed':
        for (const waits of this.waits.values()) waits.browser.delete(msg.request_id);
        this.badge.setBrowserWaiting(msg.request_id, false);
        void this.notifications.clearWaiting('browser', msg.request_id);
        this.broadcastHelper(msg);
        return;

      case 'task_changed': {
        const id = msg.session_id ?? this.session?.session_id;
        if (id) this.updateSession(id, { task_id: msg.task_id, task_title: msg.title, task_status: msg.status });
        const tasks = this.waitsOf(msg.session_id).tasks;
        if (msg.status === 'waiting_approval') {
          tasks.set(msg.task_id, 'approval');
          void this.notifications.notifyWaiting('approval', msg.task_id);
        } else if (msg.status === 'waiting_user_input') {
          tasks.set(msg.task_id, 'input');
          void this.notifications.notifyWaiting('input', msg.task_id);
        } else {
          tasks.delete(msg.task_id);
          void this.notifications.clearWaiting('approval', msg.task_id);
          void this.notifications.clearWaiting('input', msg.task_id);
        }
        this.badge.setTaskWaiting(this.anyTaskWaiting());
        this.broadcastHelper(msg);
        return;
      }

      case 'exit': {
        if (this.hello?.session_secrets?.[msg.session_id]) {
          const { [msg.session_id]: _ended, ...rest } = this.hello.session_secrets;
          this.hello = { ...this.hello, session_secrets: rest };
        }
        const known = this.sessions.delete(msg.session_id);
        const current = this.session?.session_id === msg.session_id;
        if (!known && !current) return;
        this.replayRequesters.delete(msg.session_id);
        this.limitsBySession.delete(msg.session_id);
        if (current) {
          this.rememberEnded(this.session, msg.user_stopped ? 'user_stopped' : undefined);
          this.session = null;
        }
        // Whichever session it was, only its own values go; the last one out takes the unowned ones too.
        void clearSessionValues(this.sessions.size > 0 ? msg.session_id : undefined).catch(() => {});
        // Only this session's waits end; the others keep theirs.
        this.endWaits(msg.session_id);
        if (this.sessions.size > 0) {
          this.badge.setTerminalActivity(this.combinedActivity());
        } else {
          this.waits.clear();
          this.badge.clearTerminalState();
          void this.notifications.clearAllWaiting();
        }
        this.broadcastHelper(msg);
        return;
      }

      case 'event':
        // While the panel is closed, drop pty_output. The panel requests `replay` on reopen.
        if (this.panelPorts.size === 0) return;
        this.broadcastHelper(msg);
        return;

      case 'replay':
        this.relayReplay(msg);
        return;

      case 'folder_picked':
      case 'folder_pick_cancelled':
      case 'conversation':
      case 'folders_checked':
        this.relayPickAnswer(msg);
        return;

      case 'image_attached':
      case 'image_removed':
        this.relayAttachAnswer(msg);
        return;

      case 'limits':
        // Only a session that is running keeps its limits.
        if (this.sessions.has(msg.session_id) || this.session?.session_id === msg.session_id) this.limitsBySession.set(msg.session_id, msg);
        this.broadcastHelper(msg);
        return;

      case 'error':
        if (msg.request_id === undefined) this.broadcastHelper(msg);
        else if (this.attachRequests.has(msg.request_id)) this.relayAttachAnswer(msg);
        else this.relayPickAnswer(msg);
        return;

      case 'workspaces':
      case 'workspace_add_cancelled':
        this.broadcastHelper(msg);
        return;
    }
  }

  /** Updates a known session's entry, and the current session when it is that one. */
  private updateSession(sessionId: string, patch: Partial<RunningSessionInfo>): void {
    const known = this.sessions.get(sessionId);
    if (!known) return;
    const next = { ...known, ...patch };
    this.sessions.set(sessionId, next);
    if (this.session?.session_id === sessionId) this.session = next;
  }

  /** A message without a session id belongs to the current session. */
  private waitsOf(sessionId: string | undefined): SessionWaits {
    const key = sessionId ?? this.session?.session_id ?? '';
    let waits = this.waits.get(key);
    if (!waits) {
      waits = { browser: new Set(), tasks: new Map() };
      this.waits.set(key, waits);
    }
    return waits;
  }

  private anyTaskWaiting(): boolean {
    for (const waits of this.waits.values()) if (waits.tasks.size > 0) return true;
    return false;
  }

  /** Clears one session's waits from the badge and notifications. */
  private endWaits(sessionId: string): void {
    const waits = this.waits.get(sessionId);
    if (!waits) return;
    this.waits.delete(sessionId);
    for (const requestId of waits.browser) {
      this.badge.setBrowserWaiting(requestId, false);
      void this.notifications.clearWaiting('browser', requestId);
    }
    for (const [taskId, kind] of waits.tasks) void this.notifications.clearWaiting(kind, taskId);
    this.badge.setTaskWaiting(this.anyTaskWaiting());
  }

  /** Busy while any session is busy. */
  private combinedActivity(): 'busy' | 'idle' {
    for (const s of this.sessions.values()) if ((s.activity ?? 'busy') === 'busy') return 'busy';
    return 'idle';
  }

  private handleNativeDisconnect(port: chrome.runtime.Port): void {
    const err = chrome.runtime.lastError?.message;
    // Ignore stale disconnect events from an already replaced port.
    if (this.nativePort !== port) return;

    this.nativePort = null;
    this.hello = undefined;
    const ended = this.rememberEnded(this.session, 'helper_disconnected');
    void clearSessionValues().catch(() => {});
    this.session = null;
    this.sessions.clear();
    this.waits.clear();
    this.replayRequesters.clear();
    this.pickRequests.clear();
    this.attachRequests.clear();
    this.limitsBySession.clear();
    this.badge.clearTerminalState();
    void this.notifications.clearAllWaiting();

    this.lastErrorMessage = err;

    if (err && NOT_INSTALLED_RE.test(err)) {
      this.state = 'not_installed';
      this.broadcastStatus(ended);
      return;
    }

    if (this.reconnectAttempt < this.maxReconnectAttempts) {
      const delay = Math.min(this.baseReconnectMs * 2 ** this.reconnectAttempt, this.maxReconnectMs);
      this.reconnectAttempt += 1;
      this.state = 'connecting';
      this.broadcastStatus(ended);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.intentionalDisconnect) void this.connect(true);
      }, delay);
      return;
    }

    this.state = 'disconnected';
    this.broadcastStatus(ended);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private buildStatusMessage(): SwToPanelMessage {
    const status = this.getStatus();
    const out: Extract<SwToPanelMessage, { kind: 'status' }> = {
      kind: 'status',
      state: status.state,
      session: status.session,
      sessions: status.sessions,
    };
    if (status.error !== undefined) out.error = status.error;
    if (status.hello !== undefined) out.hello = status.hello;
    return out;
  }

  private broadcastStatus(ended?: EndedSessionRecord): void {
    const msg = { ...this.buildStatusMessage(), ...(ended ? { ended } : {}) };
    for (const port of this.panelPorts) this.postToPanel(port, msg);
  }

  private broadcastHelper(message: HelperToExtMessage): void {
    const msg: SwToPanelMessage = { kind: 'helper', message };
    for (const port of this.panelPorts) this.postToPanel(port, msg);
  }

  private postToPanel(port: chrome.runtime.Port, msg: SwToPanelMessage): void {
    try {
      port.postMessage(msg);
    } catch {
      this.panelPorts.delete(port);
    }
  }
}
