// The ＋ menu's inputs, read from the settings and the terminal controller. Pure.
import { ACCOUNT_CLIS, type AccountCli } from '../../lib/accounts';
import type { ProtectionStatus } from '../../lib/native/protocol';
import type { Settings } from '../../lib/settings';
import { worstProtection } from '../terminal-protection';
import type { TerminalController } from '../terminal-hook';
import { openSessionsOf, type AccountOf } from './session-accounts';
import { newSessionCandidates, type CandidateInput, type NewSessionCandidates } from './newSessionCandidates';

type TerminalFacts = Pick<TerminalController, 'connectionState' | 'hello' | 'sessions'>;

/** Per CLI, the worst folder protection the helper reported for its running sessions. */
function protectionOf(sessions: TerminalFacts['sessions']): Partial<Record<AccountCli, ProtectionStatus>> {
  return Object.fromEntries(
    ACCOUNT_CLIS.flatMap((cli) => {
      const worst = worstProtection(sessions.filter((s) => s.agent === cli).map((s) => s.protection));
      return worst ? [[cli, worst]] : [];
    }),
  );
}

export function candidateInput(settings: Settings, terminal: TerminalFacts, accountOf?: AccountOf, chatTabs: Readonly<Record<string, number>> = {}): CandidateInput {
  return {
    terminalEnabled: !!settings.terminal?.enabled,
    helperPresent: terminal.connectionState === 'connected' && !!terminal.hello,
    installedClis: (terminal.hello?.agents ?? []).map((a) => a.id),
    accounts: settings.accounts ?? [],
    providers: settings.providers.map((p) => ({ id: p.id, name: p.name, model: p.model })),
    open: [
      ...Object.entries(chatTabs).flatMap(([providerId, n]) => Array.from({ length: n }, () => ({ kind: 'chat' as const, providerId }))),
      ...openSessionsOf(terminal.sessions, accountOf),
    ],
    protectionOf: protectionOf(terminal.sessions),
  };
}

export const candidatesFor = (settings: Settings, terminal: TerminalFacts, accountOf?: AccountOf, chatTabs?: Readonly<Record<string, number>>): NewSessionCandidates =>
  newSessionCandidates(candidateInput(settings, terminal, accountOf, chatTabs));
