// Where the terminal of a CLI session is shown (G1). With the session screen on, the Terminal top tab
// is gone: a CLI session is a tab of the chat's session row, and its terminal takes the place of the
// conversation in the Chat tab. With the screen off the Terminal top tab is used, as before.
import { useCallback, useRef, useState } from 'react';
import type { AccountCli } from '../../lib/accounts';
import { helperIdOf } from './cli-tabs';

/** A CLI picked in ＋ that has not started yet: a tab of its own, where its own start form is. */
export interface CliDraft {
  id: string;
  cli: AccountCli;
  accountId: string;
}

export interface CliScreen {
  /** The terminal lives in the Chat tab (session screen and terminal both on). */
  embedded: boolean;
  /** The terminal screen is on show in the Chat tab. */
  shown: boolean;
  /** Changes each time the user picks a CLI tab in the row (the terminal's start form closes then). */
  selectNonce: number;
  /** Shows the terminal: in the Chat tab when embedded, else on the Terminal top tab. */
  open: () => void;
  /** Shows the terminal on the session of a row tab (a cli-tabs tab id). */
  openSession: (tabId: string) => void;
  /** Leaves the terminal screen (a conversation or another top tab is shown). */
  hide: () => void;
  /** The new-session tabs, in the order they were opened; each stays until it starts or is closed. */
  drafts: readonly CliDraft[];
  /** The new-session tab on show (its start form, not a running session), if one is. */
  shownDraft: CliDraft | undefined;
  /** A CLI picked in ＋: opens a new-session tab of its own and shows it. Other tabs are left as they are. */
  startDraft: (cli: AccountCli, accountId: string) => void;
  /** Shows that new-session tab again, as the user left it. */
  showDraft: (id: string) => void;
  /** Takes that new-session tab away; nothing was started, so nothing ends. */
  closeDraft: (id: string) => void;
  /** A session started from that tab: the tab gives way to the session's own. */
  draftStarted: (id: string) => void;
}

export interface CliScreenArgs {
  embedded: boolean;
  showTop: (tab: 'chat' | 'terminal') => void;
  selectSession: (sessionId: string) => void;
}

export function useCliScreen({ embedded, showTop, selectSession }: CliScreenArgs): CliScreen {
  const [on, setOn] = useState(false);
  const [selectNonce, setSelectNonce] = useState(0);
  const [drafts, setDrafts] = useState<readonly CliDraft[]>([]);
  const [shownDraftId, setShownDraftId] = useState<string>();
  const draftSeq = useRef(0);
  const open = useCallback(() => {
    if (!embedded) return showTop('terminal');
    setOn(true);
    showTop('chat');
  }, [embedded, showTop]);
  const openSession = useCallback(
    (tabId: string) => {
      selectSession(helperIdOf(tabId));
      setSelectNonce((n) => n + 1);
      setShownDraftId(undefined);
      open();
    },
    [selectSession, open],
  );
  const hide = useCallback(() => {
    setOn(false);
    setShownDraftId(undefined);
  }, []);
  const startDraft = useCallback(
    (cli: AccountCli, accountId: string) => {
      draftSeq.current += 1;
      const id = `d${draftSeq.current}`;
      setDrafts((now) => [...now, { id, cli, accountId }]);
      setShownDraftId(id);
      open();
    },
    [open],
  );
  const showDraft = useCallback(
    (id: string) => {
      if (!drafts.some((d) => d.id === id)) return;
      setShownDraftId(id);
      open();
    },
    [drafts, open],
  );
  const closeDraft = useCallback((id: string) => {
    setDrafts((now) => now.filter((d) => d.id !== id));
    setShownDraftId((shown) => (shown === id ? undefined : shown));
  }, []);
  const shownDraft = drafts.find((d) => d.id === shownDraftId);
  return { embedded, shown: embedded && on, selectNonce, open, openSession, hide, drafts, shownDraft, startDraft, showDraft, closeDraft, draftStarted: closeDraft };
}
