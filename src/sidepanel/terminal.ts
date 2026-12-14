import type { PersonalAudit } from '../lib/agent/personal-tools';
import type { AuditEvent } from '../lib/native/audit-queue';
/**
 * Side panel terminal client: connects to the Service Worker's 'terminal' runtime port,
 * relays Native Messaging helper messages, decodes base64 PTY output, and exposes React state.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import { chromeEndedSessionStore, type EndedSessionStore } from '../lib/native/ended-session';
import { hasNativeMessagingPermission } from '../lib/native/permissions';
import {
  TERMINAL_PORT_NAME,
  type ActivityState,
  type AgentTier,
  type DetectedAgent,
  type ExtToHelperMessage,
  type HelperHelloMessage,
  type HelperToExtMessage,
  type NativeConnectionState,
  type PanelToSwMessage,
  type RunningSessionInfo,
  type SwToPanelMessage,
  type TaskStatus,
  type WorkspaceInfo,
  type WorkspaceMode,
} from '../lib/native/protocol';
import { WORKSPACE_TOOLS } from '../lib/native/workspace-tools';

/** One-line helper installer command (Section 4.3). */
export const HELPER_INSTALL_CMD = 'curl -fsSL https://raw.githubusercontent.com/m-kim77/palinurus/main/install.sh | sh';

const MAX_PENDING_OUTPUT_CHUNKS = 512;
/** Longest helper error text shown in the terminal tab. */
export const MAX_ERROR_TEXT_LENGTH = 300;

/** The helper's start errors in the panel's language, by code; other codes show the helper's own message. */
const HELPER_ERROR_TEXT: Record<string, (() => string) | undefined> = {
  workspace_not_initialized: () => t(
    '이 폴더의 Claude 설정(.claude/settings.json, .claude/hooks/guard)이 Palinurus가 만든 것이 아니거나 보호 규칙이 빠져 있습니다. 빈 폴더를 고르거나 그 파일들을 지운 뒤 다시 시도하세요.',
    'This folder\'s Claude settings (.claude/settings.json, .claude/hooks/guard) were not created by Palinurus or are missing its protection. Pick an empty folder, or remove those files and try again.',
  ),
  cli_not_installed: () => t(
    '선택한 에이전트가 설치되어 있지 않거나 찾을 수 없습니다. 설치한 뒤 다시 시도하세요.',
    'The selected agent is not installed or could not be found. Install it, then try again.',
  ),
  mcp_unavailable: () => t(
    '에이전트에 브라우저 연결을 넘기지 못했습니다(포트 또는 토큰 없음). Palinurus 확장을 다시 불러온 뒤 시도하세요.',
    'Palinurus could not give the agent its browser connection (port or token missing). Reload the Palinurus extension and try again.',
  ),
  unsupported_workspace_mode: () => t(
    '선택한 에이전트는 이 작업 공간의 모드에서 쓸 수 없습니다. 다른 에이전트나 작업 공간을 고르세요.',
    'The selected agent cannot run in this workspace\'s mode. Choose another agent or workspace.',
  ),
  codex_config_conflict: () => t(
    'Codex config.toml의 Palinurus MCP 항목이 안전하게 바꿀 수 없는 형태입니다. mcp_servers 아래 palinurus 항목을 지우거나 단순하게 고친 뒤 다시 시작하세요.',
    'Your Codex config.toml has a Palinurus MCP entry in a form Palinurus cannot replace safely. Remove or simplify the palinurus entry under mcp_servers, then start again.',
  ),
  folder_dialog_busy: () => t(
    '폴더 선택 창이 이미 열려 있습니다. 먼저 그 창을 마치거나 닫으세요.',
    'A folder dialog is already open. Finish or close it first.',
  ),
};

/** Plain, length-capped text for a helper error; control characters are dropped, empty falls back to a generic line. */
export function describeHelperError(message: string | undefined, code?: string): string {
  const known = code ? HELPER_ERROR_TEXT[code]?.() : undefined;
  if (known) return known;
  // eslint-disable-next-line no-control-regex
  const cleaned = (message ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return t('터미널에서 문제가 생겼습니다. 헬퍼 연결을 확인해 주세요.', 'Something went wrong with the terminal. Check the helper connection.');
  return cleaned.length > MAX_ERROR_TEXT_LENGTH ? `${cleaned.slice(0, MAX_ERROR_TEXT_LENGTH - 1)}…` : cleaned;
}

export interface NavigatorLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

/** True on macOS. 0.1.3 ships macOS only; other platforms see a "coming soon" notice (Section 6). */
export function isMacPlatform(nav?: NavigatorLike): boolean {
  const info: NavigatorLike | undefined =
    nav ?? (typeof navigator !== 'undefined' ? (navigator as unknown as NavigatorLike) : undefined);
  if (!info) return false;
  const uaPlatform = info.userAgentData?.platform;
  if (typeof uaPlatform === 'string' && uaPlatform.length > 0) {
    return /mac/i.test(uaPlatform);
  }
  if (typeof info.platform === 'string' && info.platform.length > 0) {
    return /mac/i.test(info.platform);
  }
  if (typeof info.userAgent === 'string' && info.userAgent.length > 0) {
    return /macintosh|mac os x/i.test(info.userAgent);
  }
  return false;
}

/** Decodes a base64 string into raw UTF-8 bytes so xterm.js handles split multi-byte characters cleanly. */
export function decodeBase64Bytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

/** Filters detected agents to those permitted for the chosen workspace mode (Section 0 Decision 2 & 4.1). */
export function filterAgentsForWorkspace(agents: readonly DetectedAgent[], mode: WorkspaceMode): DetectedAgent[] {
  return agents.filter((agent) => {
    if (mode === 'assistant' && agent.tier === 'experimental') return false;
    if (agent.modes && !agent.modes.includes(mode)) return false;
    return true;
  });
}

export function agentTierLabel(tier: AgentTier): string {
  switch (tier) {
    case 'full':
      return t('완전', 'Full');
    case 'experimental':
      return t('실험', 'Experimental');
    case 'integrated':
      return t('통합', 'Integrated');
  }
}

export function workspaceModeLabel(mode: WorkspaceMode): string {
  return mode === 'assistant' ? t('비서', 'Assistant') : t('개발자', 'Developer');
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
  signal?: string;
  task_id?: string;
}

export interface StartSessionOptions {
  workspace_id: string;
  agent: string;
  cols: number;
  rows: number;
  mcp: { port: number; token: string };
  task_id?: string;
  resume?: boolean;
}

export interface TerminalSnapshot {
  connectionState: NativeConnectionState;
  connectionError?: string;
  hello?: HelperHelloMessage;
  workspaces: WorkspaceInfo[];
  workspacesLoaded: boolean;
  lastAddedWorkspaceId?: string;
  session: RunningSessionInfo | null;
  activity: ActivityState | null;
  task: TerminalTaskInfo | null;
  exited: ExitedSessionInfo | null;
  browserWaiting?: boolean;
  versionMismatch?: string;
  lastError?: string;
}

export type OutputListener = (bytes: Uint8Array, source: 'event' | 'replay') => void;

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
  activity: null,
  task: null,
  exited: null,
  browserWaiting: false,
};

export class TerminalClient {
  private readonly connectPort: () => chrome.runtime.Port;
  private readonly hasPermission: () => Promise<boolean>;
  private autoConnect: boolean;
  private readonly endedStore: EndedSessionStore;

  private port: chrome.runtime.Port | null = null;
  private snapshot: TerminalSnapshot = { ...INITIAL_SNAPSHOT };
  private readonly stateListeners = new Set<(snap: TerminalSnapshot) => void>();
  private readonly outputListeners = new Set<OutputListener>();
  private readonly pendingOutput: Array<{ bytes: Uint8Array; source: 'event' | 'replay' }> = [];

  private autoConnectAttempted = false;
  private replayedSessionId: string | null = null;
  /**
   * Session whose replay was requested but has not started arriving. Live output sent before the
   * helper's replay marker is already inside the snapshot, so it is dropped to avoid writing it twice.
   */
  private awaitingReplaySessionId: string | null = null;
  private endedLoaded = false;
  private pendingWorkspaces: WorkspaceInfo[] | null = null;
  private pendingAddedWorkspaceId: string | undefined = undefined;
  private readonly waitingRequests = new Set<string>();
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
    if (!record || this.disposed || this.snapshot.session || this.snapshot.exited) return;
    this.update({ exited: { session_id: '', workspace_id: record.workspace_id, agent: record.agent } });
  }

  private rememberEnded(workspaceId: string, agent: string): void {
    if (!workspaceId || !agent) return;
    void this.endedStore.save({ workspace_id: workspaceId, agent, ended_at: new Date().toISOString() }).catch(() => {});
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
    const trimmed = name.trim();
    if (!trimmed) return;
    this.sendHelper({ type: 'add_workspace', mode, name: trimmed });
  }

  openFolder(workspaceId: string): void {
    if (!workspaceId) return;
    this.sendHelper({ type: 'open_folder', workspace_id: workspaceId });
  }

  startSession(opts: StartSessionOptions): void {
    this.update({ lastError: undefined });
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

    const workspace = this.snapshot.workspaces.find((w) => w.workspace_id === opts.workspace_id);
    if (workspace?.mode === 'assistant') {
      // The helper initializes the folder synchronously and replies only on failure.
      this.sendHelper({ type: 'init_workspace', workspace_id: workspace.workspace_id, tools: WORKSPACE_TOOLS });
    }
    this.sendHelper(message);
  }

  auditPersonal(event: PersonalAudit): void {
    const details = event.action === 'fill_personal'
      ? { field_id: event.field_id, site: event.site }
      : { labels: event.labels };
    this.audit({ type: 'audit', action: event.action, details });
  }

  /**
   * Sends an audit event through the service worker's queue, so it is kept while the helper is away.
   * The running session's ids are added when there is one.
   */
  audit(event: AuditEvent): void {
    const session = this.snapshot.session;
    this.attach();
    this.post({
      kind: 'audit',
      event: session ? { ...event, session_id: session.session_id, workspace_id: session.workspace_id } : event,
    });
  }

  sendInput(data: string): void {
    const sessionId = this.snapshot.session?.session_id;
    if (!sessionId) return;
    this.sendHelper({ type: 'input', session_id: sessionId, data });
  }

  sendResize(cols: number, rows: number): void {
    const sessionId = this.snapshot.session?.session_id;
    if (!sessionId) return;
    const c = Math.round(cols);
    const r = Math.round(rows);
    if (c < 1 || c > 1000 || r < 1 || r > 1000) return;
    this.sendHelper({ type: 'resize', session_id: sessionId, cols: c, rows: r });
  }

  requestReplay(sessionId?: string): void {
    const id = sessionId ?? this.snapshot.session?.session_id;
    if (!id) return;
    this.replayedSessionId = id;
    this.awaitingReplaySessionId = id;
    this.sendHelper({ type: 'replay', session_id: id });
  }

  stopSession(): void {
    const sessionId = this.snapshot.session?.session_id;
    if (!sessionId) return;
    const session = this.snapshot.session;
    if (session) this.rememberEnded(session.workspace_id, session.agent);
    this.sendHelper({ type: 'stop', session_id: sessionId });
  }

  clearError(): void {
    if (this.snapshot.lastError !== undefined) {
      this.update({ lastError: undefined });
    }
  }

  private sendHelper(message: ExtToHelperMessage): void {
    this.attach();
    this.post({ kind: 'helper', message });
  }

  private post(msg: PanelToSwMessage): void {
    if (!this.port) return;
    try {
      this.port.postMessage(msg);
    } catch {
      // Ignore closed port
    }
  }

  private readonly handlePortDisconnect = (): void => {
    this.port = null;
    this.awaitingReplaySessionId = null;
    if (!this.disposed) {
      this.update({ connectionState: 'disconnected' });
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
    const nextHello = msg.state === 'connected' ? (msg.hello ?? prevHello) : undefined;
    const nextSession = msg.session ?? null;

    if (msg.state !== 'connected') {
      this.pendingWorkspaces = null;
      this.pendingAddedWorkspaceId = undefined;
      this.waitingRequests.clear();
    }
    if (!nextSession) {
      this.waitingRequests.clear();
    }

    this.update({
      connectionState: msg.state,
      connectionError: msg.error,
      hello: nextHello,
      session: nextSession,
      activity: nextSession ? (nextSession.activity ?? this.snapshot.activity ?? 'busy') : null,
      browserWaiting: this.waitingRequests.size > 0,
      task: this.taskForSession(nextSession),
      ...(nextSession ? { exited: null } : {}),
      ...(msg.state !== 'connected' ? { workspaces: [], workspacesLoaded: false, lastAddedWorkspaceId: undefined, versionMismatch: undefined } : {}),
    });

    if (msg.state === 'disconnected' && this.autoConnect && !this.autoConnectAttempted) {
      void this.tryAutoConnect();
    }

    if (nextHello && !this.snapshot.workspacesLoaded) {
      this.listWorkspaces();
    }

    if (nextSession) this.forgetEnded();

    if (nextSession && this.replayedSessionId !== nextSession.session_id) {
      this.requestReplay(nextSession.session_id);
    }
  }

  /** The task shown in the status line: the service worker's last task_changed for this session, else what we hold. */
  private taskForSession(session: RunningSessionInfo | null): TerminalTaskInfo | null {
    if (!session) return null;
    if (session.task_id && session.task_title !== undefined && session.task_status) {
      return { task_id: session.task_id, title: session.task_title, status: session.task_status };
    }
    const held = this.snapshot.task;
    return held && (!session.task_id || held.task_id === session.task_id) ? held : null;
  }

  private handleHelperMessage(msg: HelperToExtMessage): void {
    switch (msg.type) {
      case 'hello': {
        const nextSession = msg.session ?? null;
        this.update({
          connectionState: 'connected',
          connectionError: undefined,
          hello: msg,
          session: nextSession,
          activity: nextSession ? (nextSession.activity ?? 'busy') : null,
          ...(nextSession ? { exited: null } : {}),
        });
        if (nextSession) this.forgetEnded();
        this.listWorkspaces();
        if (nextSession && this.replayedSessionId !== nextSession.session_id) {
          this.requestReplay(nextSession.session_id);
        }
        return;
      }

      case 'workspaces': {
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
        const exited = this.snapshot.exited;
        const workspaceGone = !!exited && !merged.some((w) => w.workspace_id === exited.workspace_id);
        this.update({
          workspaces: merged,
          workspacesLoaded: true,
          ...(addedId !== undefined ? { lastAddedWorkspaceId: addedId } : {}),
          ...(workspaceGone ? { exited: null } : {}),
        });
        if (workspaceGone) this.forgetEnded();
        return;
      }

      case 'started':
        this.replayedSessionId = msg.session_id;
        this.awaitingReplaySessionId = null;
        this.forgetEnded();
        this.waitingRequests.clear();
        this.update({
          session: {
            session_id: msg.session_id,
            workspace_id: msg.workspace_id,
            agent: msg.agent,
            activity: 'busy',
          },
          activity: 'busy',
          task: null,
          exited: null,
          browserWaiting: false,
        });
        return;

      case 'event': {
        if (msg.event !== 'pty_output') return;
        if (msg.session_id === this.awaitingReplaySessionId) return;
        const bytes = decodeBase64Bytes(msg.data);
        this.emitOutput(bytes, 'event');
        return;
      }

      case 'replay': {
        if (msg.session_id === this.awaitingReplaySessionId) this.awaitingReplaySessionId = null;
        const bytes = decodeBase64Bytes(msg.data);
        this.emitOutput(bytes, 'replay');
        return;
      }

      case 'activity':
        if (this.snapshot.session && this.snapshot.session.session_id === msg.session_id) {
          this.update({
            session: { ...this.snapshot.session, activity: msg.state },
            activity: msg.state,
          });
        }
        return;

      case 'task_changed': {
        const current = this.snapshot.session;
        if (msg.session_id && current && current.session_id !== msg.session_id) return;
        this.update({
          task: { task_id: msg.task_id, title: msg.title, status: msg.status },
          ...(current ? { session: { ...current, task_id: msg.task_id } } : {}),
        });
        return;
      }

      case 'exit': {
        const prev = this.snapshot.session;
        const exited: ExitedSessionInfo = {
          session_id: msg.session_id,
          workspace_id: prev?.workspace_id ?? '',
          agent: prev?.agent ?? '',
          code: msg.code,
          ...(msg.signal ? { signal: msg.signal } : {}),
          ...(this.snapshot.task?.task_id ? { task_id: this.snapshot.task.task_id } : prev?.task_id ? { task_id: prev.task_id } : {}),
        };
        if (this.replayedSessionId === msg.session_id) this.replayedSessionId = null;
        if (this.awaitingReplaySessionId === msg.session_id) this.awaitingReplaySessionId = null;
        this.rememberEnded(exited.workspace_id, exited.agent);
        this.waitingRequests.clear();
        this.update({
          session: null,
          activity: null,
          exited,
          browserWaiting: false,
        });
        return;
      }

      case 'error':
        if (msg.code === 'version_mismatch') {
          this.update({ versionMismatch: msg.message });
          return;
        }
        if (msg.session_id && msg.session_id === this.awaitingReplaySessionId) this.awaitingReplaySessionId = null;
        this.update({ lastError: describeHelperError(msg.message, msg.code) });
        return;

      case 'browser_waiting': {
        if (msg.session_id && this.snapshot.session && this.snapshot.session.session_id !== msg.session_id) return;
        this.waitingRequests.add(msg.request_id);
        if (!this.snapshot.browserWaiting) this.update({ browserWaiting: true });
        return;
      }

      case 'browser_resumed': {
        if (msg.session_id && this.snapshot.session && this.snapshot.session.session_id !== msg.session_id) return;
        this.waitingRequests.delete(msg.request_id);
        const waiting = this.waitingRequests.size > 0;
        if (this.snapshot.browserWaiting !== waiting) this.update({ browserWaiting: waiting });
        return;
      }
    }
  }

  private emitOutput(bytes: Uint8Array, source: 'event' | 'replay'): void {
    if (this.outputListeners.size === 0) {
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

  private update(patch: Partial<TerminalSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.stateListeners) fn(this.snapshot);
  }
}

export interface TerminalController extends TerminalSnapshot {
  connect: () => void;
  disconnect: () => void;
  listWorkspaces: () => void;
  addWorkspace: (mode: WorkspaceMode, name: string) => void;
  openFolder: (workspaceId: string) => void;
  startSession: (opts: StartSessionOptions) => void;
  auditPersonal: (event: PersonalAudit) => void;
  audit: (event: AuditEvent) => void;
  sendInput: (data: string) => void;
  sendResize: (cols: number, rows: number) => void;
  requestReplay: (sessionId?: string) => void;
  stopSession: () => void;
  subscribeOutput: (fn: OutputListener) => () => void;
  clearError: () => void;
}

/**
 * Connects the side panel to the Service Worker's terminal port while the terminal feature is
 * enabled or while Settings -> Terminal needs to inspect helper status.
 */
export function useTerminal(enabled: boolean): TerminalController {
  const clientRef = useRef<TerminalClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new TerminalClient({ autoConnect: enabled });
  }
  const client = clientRef.current;
  const [snap, setSnap] = useState<TerminalSnapshot>(() => client.getSnapshot());

  useEffect(() => {
    const unsub = client.subscribeState(setSnap);
    client.attach();
    return () => {
      unsub();
    };
  }, [client]);

  useEffect(() => {
    client.setAutoConnect(enabled);
  }, [client, enabled]);

  useEffect(() => {
    return () => {
      client.dispose();
      clientRef.current = null;
    };
  }, [client]);

  const actions = useMemo(
    () => ({
      connect: () => client.connect(),
      disconnect: () => client.disconnect(),
      listWorkspaces: () => client.listWorkspaces(),
      addWorkspace: (mode: WorkspaceMode, name: string) => client.addWorkspace(mode, name),
      openFolder: (workspaceId: string) => client.openFolder(workspaceId),
      startSession: (opts: StartSessionOptions) => client.startSession(opts),
      auditPersonal: (event: PersonalAudit) => client.auditPersonal(event),
      audit: (event: AuditEvent) => client.audit(event),
      sendInput: (data: string) => client.sendInput(data),
      sendResize: (cols: number, rows: number) => client.sendResize(cols, rows),
      requestReplay: (sessionId?: string) => client.requestReplay(sessionId),
      stopSession: () => client.stopSession(),
      subscribeOutput: (fn: OutputListener) => client.subscribeOutput(fn),
      clearError: () => client.clearError(),
    }),
    [client],
  );

  return useMemo(() => ({ ...snap, ...actions }), [snap, actions]);
}
