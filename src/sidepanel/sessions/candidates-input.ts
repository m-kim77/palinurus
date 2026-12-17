// The ＋ menu's inputs, read from the settings and the terminal controller. Pure.
import type { Settings } from '../../lib/settings';
import type { TerminalController } from '../terminal-hook';
import { openSessionsOf, type AccountOf } from './session-accounts';
import { newSessionCandidates, type CandidateInput, type NewSessionCandidates } from './newSessionCandidates';

type TerminalFacts = Pick<TerminalController, 'connectionState' | 'hello' | 'sessions'>;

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
  };
}

export const candidatesFor = (settings: Settings, terminal: TerminalFacts, accountOf?: AccountOf, chatTabs?: Readonly<Record<string, number>>): NewSessionCandidates =>
  newSessionCandidates(candidateInput(settings, terminal, accountOf, chatTabs));
