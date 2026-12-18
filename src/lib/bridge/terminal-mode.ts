import type { RunningSessionInfo, WorkspaceInfo } from '../native/protocol';
import type { TerminalSettings } from '../settings-store';

/** What the bridge needs to know of the terminal: every running session, and `session` (the latest) for older callers. */
export type TerminalView = { session: RunningSessionInfo | null; sessions?: RunningSessionInfo[]; workspaces: WorkspaceInfo[] };

/** Every running session; a view with only `session` has that one. */
export function runningSessions(terminal?: TerminalView): RunningSessionInfo[] {
  if (!terminal) return [];
  const all = terminal.sessions ?? [];
  return terminal.session && !all.some(s => s.session_id === terminal.session!.session_id) ? [...all, terminal.session] : all;
}

/**
 * Whether any running terminal session must be treated as an assistant one, where the CLI is pre-authorised
 * on the premise that risky actions are asked about. Fail safe: only a workspace positively known to be
 * a developer one follows the setting; an unloaded list or a missing workspace counts as assistant.
 */
export function assistantSessionActive(terminal?: TerminalView): boolean {
  return runningSessions(terminal).some(s => terminal!.workspaces.find(w => w.workspace_id === s.workspace_id)?.mode !== 'developer');
}

/** The terminal session whose masks to release: the one that was running and is no longer the running one. */
export function endedTerminalSession(previous: string | undefined, current: string | undefined): string | undefined {
  return previous && previous !== current ? previous : undefined;
}

/** The sessions that were running and no longer are: each is detected by its own id, whatever the others do. */
export function endedTerminalSessions(previous: readonly string[], current: readonly string[]): string[] {
  return previous.filter(id => !current.includes(id));
}

/** Whether the terminal session a call names is positively known, among all running ones, to be a developer one. */
function developerSessionCall(callSessionId: string, terminal?: TerminalView): boolean {
  const session = runningSessions(terminal).find(s => s.session_id === callSessionId);
  if (!session) return false;
  return terminal!.workspaces.find(w => w.workspace_id === session.workspace_id)?.mode === 'developer';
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

/** The running terminal sessions whose own calls may use their workspace's personal permissions. */
export function personalSessionIds(
  terminal?: TerminalView,
  enabled?: TerminalSettings,
): string[] {
  if (!enabled?.enabled) return [];
  return runningSessions(terminal).filter(session => {
    const ws = terminal!.workspaces.find(w => w.workspace_id === session.workspace_id);
    return !!ws && (ws.mode === 'assistant' || !!enabled.personalWorkspaces?.includes(ws.workspace_id));
  }).map(s => s.session_id);
}
