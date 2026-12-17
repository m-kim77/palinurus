// Which account each CLI session of this panel runs on. The helper's session list has no account, so the panel notes
// the account it started a session for and gives the CLI's default account to every session it did not start itself.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunningSessionInfo } from '../../lib/native/protocol';
import { defaultAccountId, type OpenSession } from './newSessionCandidates';
import type { AccountCli } from '../../lib/accounts';

/** The account of a start that has been sent and whose session has not shown up yet. */
export interface PendingStart {
  accountId: string;
  agent: string;
  /** Sessions that already existed: none of them is the new one. */
  known: ReadonlySet<string>;
}

export type AccountOf = ReadonlyMap<string, string>;

/**
 * The map with every session in `sessions` that is not in it yet added: the first new session of the pending start's CLI
 * takes the pending account, every other one the default account. Returns `map` itself when nothing changed.
 */
export function assignAccounts(map: AccountOf, sessions: readonly RunningSessionInfo[], pending?: PendingStart): { map: AccountOf; pending?: PendingStart } {
  let next: Map<string, string> | undefined;
  let left = pending;
  for (const s of sessions) {
    if (map.has(s.session_id)) continue;
    next ??= new Map(map);
    const takes = left && s.agent === left.agent && !left.known.has(s.session_id);
    next.set(s.session_id, takes && left ? left.accountId : defaultAccountId(s.agent as AccountCli));
    if (takes) left = undefined;
  }
  return { map: next ?? map, ...(left ? { pending: left } : {}) };
}

/** The running sessions as the ＋ menu counts them. */
export function openSessionsOf(running: readonly RunningSessionInfo[], accountOf: AccountOf = new Map()): OpenSession[] {
  return running.map((s) => ({ kind: 'cli', accountId: accountOf.get(s.session_id) ?? defaultAccountId(s.agent as AccountCli) }));
}

export interface SessionAccounts {
  accountOf: AccountOf;
  /** Call right before a start is sent: the next new session of `agent` belongs to `accountId`. */
  expectStart: (accountId: string, agent: string) => void;
}

export function useSessionAccounts(sessions: readonly RunningSessionInfo[], starting: boolean): SessionAccounts {
  const [accountOf, setAccountOf] = useState<AccountOf>(new Map());
  const mapRef = useRef(accountOf);
  const pending = useRef<PendingStart | undefined>(undefined);
  const latest = useRef(sessions);
  latest.current = sessions;

  useEffect(() => {
    const result = assignAccounts(mapRef.current, sessions, pending.current);
    // A start that is over without a new session (refused, failed) leaves nothing to wait for.
    pending.current = starting ? result.pending : undefined;
    if (result.map !== mapRef.current) {
      mapRef.current = result.map;
      setAccountOf(result.map);
    }
  }, [sessions, starting]);

  const expectStart = useCallback((accountId: string, agent: string) => {
    pending.current = { accountId, agent, known: new Set(latest.current.map((s) => s.session_id)) };
  }, []);
  return { accountOf, expectStart };
}
