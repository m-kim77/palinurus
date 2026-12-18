/** React hook over TerminalClient: one client per panel, its snapshot and actions as one controller. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PersonalAudit } from '../lib/agent/personal-tools';
import type { AuditEvent } from '../lib/native/audit-queue';
import type { AttachMime, PickFolderKind, WorkspaceMode } from '../lib/native/protocol';
import { TerminalClient, type OutputListener, type PickedFolder, type StartSessionOptions, type TerminalSnapshot } from './terminal-client';

export interface TerminalController extends TerminalSnapshot {
  connect: () => void;
  disconnect: () => void;
  listWorkspaces: () => void;
  refreshAgents: () => void;
  addWorkspace: (mode: WorkspaceMode, name: string) => void;
  openFolder: (workspaceId: string) => void;
  renameWorkspace: (workspaceId: string, name: string) => void;
  removeWorkspace: (workspaceId: string, deleteData?: boolean) => void;
  startSession: (opts: StartSessionOptions) => void;
  auditPersonal: (event: PersonalAudit, sessionId?: string | null) => void;
  audit: (event: AuditEvent, sessionId?: string | null) => void;
  conversation?: TerminalClient['conversation'];
  sendInput: (data: string, sessionId?: string) => void;
  sendResize: (cols: number, rows: number) => void;
  requestReplay: (sessionId?: string) => void;
  stopSession: (sessionId?: string) => void;
  reportAccount: (sessionId: string, accountId: string) => void;
  selectSession: (sessionId: string) => void;
  dismissEnded: (sessionId: string) => void;
  attachImage: (sessionId: string, mime: AttachMime, dataBase64: string) => Promise<string>;
  removeImage: (sessionId: string, path: string) => Promise<void>;
  subscribeOutput: (fn: OutputListener) => () => void;
  clearError: () => void;
  pickFolder: (kind?: PickFolderKind) => Promise<PickedFolder | null>;
  confirmProtection: () => void;
  dismissProtection: () => void;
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
      refreshAgents: () => client.refreshAgents(),
      addWorkspace: (mode: WorkspaceMode, name: string) => client.addWorkspace(mode, name),
      openFolder: (workspaceId: string) => client.openFolder(workspaceId),
      renameWorkspace: (workspaceId: string, name: string) => client.renameWorkspace(workspaceId, name),
      removeWorkspace: (workspaceId: string, deleteData?: boolean) => client.removeWorkspace(workspaceId, deleteData),
      startSession: (opts: StartSessionOptions) => client.startSession(opts),
      auditPersonal: (event: PersonalAudit, sessionId?: string | null) => client.auditPersonal(event, sessionId),
      audit: (event: AuditEvent, sessionId?: string | null) => client.audit(event, sessionId),
      conversation: (id: string) => client.conversation(id),
      sendInput: (data: string, sessionId?: string) => client.sendInput(data, sessionId),
      sendResize: (cols: number, rows: number) => client.sendResize(cols, rows),
      requestReplay: (sessionId?: string) => client.requestReplay(sessionId),
      stopSession: (sessionId?: string) => client.stopSession(sessionId),
      reportAccount: (sessionId: string, accountId: string) => client.reportAccount(sessionId, accountId),
      selectSession: (sessionId: string) => client.selectSession(sessionId),
      dismissEnded: (sessionId: string) => client.dismissEnded(sessionId),
      attachImage: (sessionId: string, mime: AttachMime, dataBase64: string) => client.attachImage(sessionId, mime, dataBase64),
      removeImage: (sessionId: string, path: string) => client.removeImage(sessionId, path),
      subscribeOutput: (fn: OutputListener) => client.subscribeOutput(fn),
      clearError: () => client.clearError(),
      pickFolder: (kind?: PickFolderKind) => client.pickFolder(kind),
      confirmProtection: () => client.confirmProtection(),
      dismissProtection: () => client.dismissProtection(),
    }),
    [client],
  );

  return useMemo(() => ({ ...snap, ...actions }), [snap, actions]);
}
