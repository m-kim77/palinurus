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
  session: RunningSessionInfo | null;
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

  private state: NativeConnectionState = 'disconnected';
  private lastErrorMessage: string | undefined;
  private hello: HelperHelloMessage | undefined;
  private session: RunningSessionInfo | null = null;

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
    this.replayRequesters.clear();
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
        case 'helper': {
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
    });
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
      case 'hello':
        this.hello = msg;
        this.session = msg.session ? { ...msg.session } : null;
        if (this.session) {
          this.badge.setTerminalActivity(this.session.activity ?? 'busy');
        } else {
          void clearSessionValues().catch(() => {});
          this.badge.clearTerminalState();
        }
        this.broadcastStatus();
        this.broadcastHelper(msg);
        return;

      case 'started':
        if (this.session?.session_id !== msg.session_id) void clearSessionValues().catch(() => {});
        this.session = {
          session_id: msg.session_id,
          workspace_id: msg.workspace_id,
          agent: msg.agent,
          activity: 'busy',
        };
        this.badge.setTerminalActivity('busy');
        this.broadcastHelper(msg);
        return;

      case 'activity':
        if (this.session && this.session.session_id === msg.session_id) {
          this.session = { ...this.session, activity: msg.state };
        }
        this.badge.setTerminalActivity(msg.state);
        this.broadcastHelper(msg);
        return;

      case 'browser_waiting':
        this.badge.setBrowserWaiting(msg.request_id, true);
        void this.notifications.notifyWaiting('browser', msg.request_id, { tool: msg.tool });
        this.broadcastHelper(msg);
        return;

      case 'browser_resumed':
        this.badge.setBrowserWaiting(msg.request_id, false);
        void this.notifications.clearWaiting('browser', msg.request_id);
        this.broadcastHelper(msg);
        return;

      case 'task_changed':
        if (this.session && (!msg.session_id || msg.session_id === this.session.session_id)) {
          this.session = { ...this.session, task_id: msg.task_id, task_title: msg.title, task_status: msg.status };
        }
        if (msg.status === 'waiting_approval') {
          this.badge.setTaskWaiting(true);
          void this.notifications.notifyWaiting('approval', msg.task_id);
        } else if (msg.status === 'waiting_user_input') {
          this.badge.setTaskWaiting(true);
          void this.notifications.notifyWaiting('input', msg.task_id);
        } else {
          this.badge.setTaskWaiting(false);
          void this.notifications.clearWaiting('approval', msg.task_id);
          void this.notifications.clearWaiting('input', msg.task_id);
        }
        this.broadcastHelper(msg);
        return;

      case 'exit':
        if (this.session?.session_id !== msg.session_id) return;
        this.rememberEnded(this.session, msg.user_stopped ? 'user_stopped' : undefined);
        this.replayRequesters.delete(msg.session_id);
        this.session = null;
        this.badge.clearTerminalState();
        void this.notifications.clearAllWaiting();
        void clearSessionValues().catch(() => {});
        this.broadcastHelper(msg);
        return;

      case 'event':
        // While the panel is closed, drop pty_output. The panel requests `replay` on reopen.
        if (this.panelPorts.size === 0) return;
        this.broadcastHelper(msg);
        return;

      case 'replay':
        this.relayReplay(msg);
        return;

      case 'workspaces':
      case 'workspace_add_cancelled':
      case 'error':
        this.broadcastHelper(msg);
        return;
    }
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
    this.replayRequesters.clear();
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
