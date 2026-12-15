import type { RunningSessionInfo, WorkspaceInfo } from '../native/protocol';

/**
 * Whether a running terminal session must be treated as an assistant one, where the CLI is pre-authorised
 * on the premise that risky actions are asked about. Fail safe: only a workspace positively known to be
 * a developer one follows the setting; an unloaded list or a missing workspace counts as assistant.
 */
export function assistantSessionActive(
  terminal?: { session: RunningSessionInfo | null; workspaces: WorkspaceInfo[] },
): boolean {
  const session = terminal?.session;
  if (!session) return false;
  return terminal.workspaces.find(w => w.workspace_id === session.workspace_id)?.mode !== 'developer';
}

/** The terminal session whose masks to release: the one that was running and is no longer the running one. */
export function endedTerminalSession(previous: string | undefined, current: string | undefined): string | undefined {
  return previous && previous !== current ? previous : undefined;
}

type TerminalView = { session: RunningSessionInfo | null; workspaces: WorkspaceInfo[] };

/** Whether the terminal session a call names is positively known to be a developer one. */
function developerSessionCall(callSessionId: string, terminal?: TerminalView): boolean {
  const session = terminal?.session;
  if (!session || session.session_id !== callSessionId) return false;
  return terminal.workspaces.find(w => w.workspace_id === session.workspace_id)?.mode === 'developer';
}

/**
 * The "ask before risky actions" setting as the bridge must obey it: it cannot be off while an assistant
 * session runs. A call that names a terminal session is asked about too unless that session is known to be
 * a developer one: a call held while the panel was closed can arrive before the panel has heard which
 * session is running.
 */
export function confirmRiskyInForce(
  setting: boolean | undefined,
  terminal?: TerminalView,
  callSessionId?: string,
): boolean {
  if (setting !== false || assistantSessionActive(terminal)) return true;
  return !!callSessionId && !developerSessionCall(callSessionId, terminal);
}
