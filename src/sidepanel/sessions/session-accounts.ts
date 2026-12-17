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
    // An account the service worker already holds for the session (a panel opened after the start) is the answer.
    const takes = !s.account_id && left && s.agent === left.agent && !left.known.has(s.session_id);
    next.set(s.session_id, s.account_id ?? (takes && left ? left.accountId : defaultAccountId(s.agent as AccountCli)));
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

/** The sessions whose account the service worker does not hold as the panel has it. */
export function unreportedAccounts(map: AccountOf, sessions: readonly RunningSessionInfo[]): { sessionId: string; accountId: string }[] {
  return sessions.flatMap((s) => {
    const accountId = map.get(s.session_id);
    return accountId && accountId !== s.account_id ? [{ sessionId: s.session_id, accountId }] : [];
  });
}

/** `report` tells the service worker an account the panel assigned (so the record of the session's end keeps it); it is called again only if the worker's copy differs. */
export function useSessionAccounts(sessions: readonly RunningSessionInfo[], starting: boolean, report?: (sessionId: string, accountId: string) => void): SessionAccounts {
  const [accountOf, setAccountOf] = useState<AccountOf>(new Map());
  const mapRef = useRef(accountOf);
  const pending = useRef<PendingStart | undefined>(undefined);
  const reported = useRef(new Set<string>());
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
    // One report per session and account: the worker's copy reaches the panel with its next status.
    if (report) {
      for (const { sessionId, accountId } of unreportedAccounts(mapRef.current, sessions)) {
        const key = `${sessionId}\n${accountId}`;
        if (reported.current.has(key)) continue;
        reported.current.add(key);
        report(sessionId, accountId);
      }
    }
  }, [sessions, starting, report]);

  const expectStart = useCallback((accountId: string, agent: string) => {
    pending.current = { accountId, agent, known: new Set(latest.current.map((s) => s.session_id)) };
  }, []);
  return { accountOf, expectStart };
}
