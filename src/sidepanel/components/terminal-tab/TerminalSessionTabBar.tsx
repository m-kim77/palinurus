import type { Dispatch, SetStateAction } from 'react';
import type { AccountCli } from '../../../lib/accounts';
import { AllSessionsMenu } from '../../sessions/AllSessionsMenu';
import { allSessions, helperIdOf, tabIdOf, type CliTab } from '../../sessions/cli-tabs';
import { NewSessionMenu } from '../../sessions/NewSessionMenu';
import type { NewSessionCandidates } from '../../sessions/newSessionCandidates';
import { SessionPopover } from '../../sessions/SessionPopover';
import { SessionTabs } from '../../sessions/SessionTabs';
import type { SessionPop } from './types';

interface Props {
  tabs: readonly CliTab[];
  candidates: NewSessionCandidates;
  selectedSessionId: string | null;
  menu: SessionPop;
  setMenu: Dispatch<SetStateAction<SessionPop>>;
  selectSession: (sessionId: string) => void;
  /** Closes the start form: a session was chosen. */
  closeStartForm: () => void;
  onPickCli: (cli: AccountCli, accountId: string) => void;
  openStartSetting: () => void;
}

/** The session tab row with its ＋ (new CLI) and ▾ (all sessions) pop-overs. */
export function TerminalSessionTabBar({ tabs, candidates, selectedSessionId, menu, setMenu, selectSession, closeStartForm, onPickCli, openStartSetting }: Props) {
  const activeId = selectedSessionId === null ? undefined : tabIdOf(selectedSessionId);
  return (
    <div className="ss-anchor" data-testid="terminal-session-strip">
      <SessionTabs
        tabs={tabs}
        activeId={activeId}
        onSelect={(id) => {
          setMenu(null);
          closeStartForm();
          selectSession(helperIdOf(id));
        }}
        onAdd={() => setMenu((m) => (m === 'add' ? null : 'add'))}
        onShowAll={() => setMenu((m) => (m === 'all' ? null : 'all'))}
        addOpen={menu === 'add'}
        allOpen={menu === 'all'}
      />
      {menu === 'add' && (
        <SessionPopover onDismiss={() => setMenu(null)}>
          <NewSessionMenu
            candidates={candidates}
            hideModels
            onPickModel={() => {}}
            onPickCli={(cli, accountId) => {
              onPickCli(cli, accountId);
              setMenu(null);
            }}
            onClose={() => setMenu(null)}
          />
        </SessionPopover>
      )}
      {menu === 'all' && (
        <SessionPopover onDismiss={() => setMenu(null)}>
          <AllSessionsMenu
            tabs={allSessions(tabs)}
            activeId={activeId}
            onSelect={(id) => {
              closeStartForm();
              selectSession(helperIdOf(id));
            }}
            onOpenStartSetting={openStartSetting}
            onClose={() => setMenu(null)}
          />
        </SessionPopover>
      )}
    </div>
  );
}
