// The CLI sessions as tabs of a session row: shared by the chat's session row and the Terminal tab's own.
import { useCallback, useMemo } from 'react';
import type { Settings } from '../../lib/settings';
import type { TerminalController } from '../terminal-hook';
import { cliTabs, type CliTab, type CliTabInput } from './cli-tabs';

export type CliTabsTerminal = Pick<TerminalController, 'sessions' | 'endedSessions' | 'hello' | 'waitingSessionIds'>;

/**
 * The tabs of the running and ended CLI sessions. A session on a saved account is named by that
 * account (session-screen §6); the CLI's own login keeps the CLI's name.
 */
export function useCliTabs(terminal: CliTabsTerminal, accounts: Settings['accounts'], accountOf: ReadonlyMap<string, string>, laneOf?: CliTabInput['laneOf']): CliTab[] {
  const { sessions, endedSessions, waitingSessionIds } = terminal;
  const agents = terminal.hello?.agents;
  const accountNameOf = useCallback(
    (sessionId: string, agent: string) => {
      const accountId = endedSessions.find((e) => e.session_id === sessionId)?.account_id ?? accountOf.get(sessionId);
      return accountId ? (accounts ?? []).find((a) => a.id === accountId && a.cli === agent)?.name : undefined;
    },
    [endedSessions, accountOf, accounts],
  );
  return useMemo(
    () => cliTabs({ running: sessions, ended: endedSessions, agents: agents ?? [], waitingIds: waitingSessionIds, laneOf, accountNameOf }),
    [sessions, endedSessions, agents, waitingSessionIds, laneOf, accountNameOf],
  );
}
