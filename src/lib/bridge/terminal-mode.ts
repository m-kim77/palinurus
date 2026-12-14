import type { RunningSessionInfo, WorkspaceInfo } from '../native/protocol';

/** Whether a running terminal session is in an assistant workspace, where the CLI is pre-authorised on the premise that risky actions are asked about. */
export function assistantSessionActive(
  terminal?: { session: RunningSessionInfo | null; workspaces: WorkspaceInfo[] },
): boolean {
  const session = terminal?.session;
  if (!session) return false;
  return terminal.workspaces.some(w => w.workspace_id === session.workspace_id && w.mode === 'assistant');
}

/** The "ask before risky actions" setting as the bridge must obey it: it cannot be off while an assistant session runs. */
export function confirmRiskyInForce(
  setting: boolean | undefined,
  terminal?: { session: RunningSessionInfo | null; workspaces: WorkspaceInfo[] },
): boolean {
  return setting !== false || assistantSessionActive(terminal);
}
