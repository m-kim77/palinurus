// Where the terminal of a CLI session is shown (G1). With the session screen on, the Terminal top tab
// is gone: a CLI session is a tab of the chat's session row, and its terminal takes the place of the
// conversation in the Chat tab. With the screen off the Terminal top tab is used, as before.
import { useCallback, useState } from 'react';
import { helperIdOf } from './cli-tabs';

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
}

export interface CliScreenArgs {
  embedded: boolean;
  showTop: (tab: 'chat' | 'terminal') => void;
  selectSession: (sessionId: string) => void;
}

export function useCliScreen({ embedded, showTop, selectSession }: CliScreenArgs): CliScreen {
  const [on, setOn] = useState(false);
  const [selectNonce, setSelectNonce] = useState(0);
  const open = useCallback(() => {
    if (!embedded) return showTop('terminal');
    setOn(true);
    showTop('chat');
  }, [embedded, showTop]);
  const openSession = useCallback(
    (tabId: string) => {
      selectSession(helperIdOf(tabId));
      setSelectNonce((n) => n + 1);
      open();
    },
    [selectSession, open],
  );
  const hide = useCallback(() => setOn(false), []);
  return { embedded, shown: embedded && on, selectNonce, open, openSession, hide };
}
