// What each CLI session of this panel was started with (its project and rights), noted when the start is sent: the helper's
// session list has none of it. The session's start rights also become its folder grant for the panel's file tools, which the
// bridge hands to the session's lane once the lane is proven (lib/files/terminal-grants.ts).
import { useCallback, useEffect, useRef, useState } from 'react';
import { setTerminalGrant } from '../../lib/files/terminal-grants';
import type { LaneGrant } from '../../lib/files/rights';
import type { RunningSessionInfo, SessionRights } from '../../lib/native/protocol';

export interface StartedRights {
  /** The project's name; absent when the session started without a project. */
  projectName?: string;
  rights: SessionRights;
  /** The panel's own file tools' grant for this session; absent without a project (the lane then keeps the default). */
  grant?: LaneGrant;
}

/** A start that has been sent and whose session has not shown up yet. */
export interface PendingStarted {
  agent: string;
  /** Sessions that already existed: none of them is the new one. */
  known: ReadonlySet<string>;
  started: StartedRights;
}

export type StartedOf = ReadonlyMap<string, StartedRights>;

/** The map with the first new session of the pending start's CLI added; the same map when nothing changed. */
export function assignStarted(map: StartedOf, sessions: readonly RunningSessionInfo[], pending?: PendingStarted): { map: StartedOf; pending?: PendingStarted; took?: { sessionId: string; started: StartedRights } } {
  if (!pending) return { map };
  const fresh = sessions.find((s) => s.agent === pending.agent && !pending.known.has(s.session_id) && !map.has(s.session_id));
  if (!fresh) return { map, pending };
  return { map: new Map([...map, [fresh.session_id, pending.started]]), took: { sessionId: fresh.session_id, started: pending.started } };
}

export interface SessionStarts {
  startedOf: StartedOf;
  /** Call right before a start is sent: the next new session of `agent` is started with `started`. */
  expectStarted: (agent: string, started: StartedRights) => void;
}

export function useSessionStarts(sessions: readonly RunningSessionInfo[], starting: boolean): SessionStarts {
  const [startedOf, setStartedOf] = useState<StartedOf>(new Map());
  const mapRef = useRef(startedOf);
  const pending = useRef<PendingStarted | undefined>(undefined);
  const latest = useRef(sessions);
  latest.current = sessions;

  useEffect(() => {
    const result = assignStarted(mapRef.current, sessions, pending.current);
    // A start that is over without a new session (refused, failed) leaves nothing to wait for.
    pending.current = starting ? result.pending : undefined;
    if (result.took) {
      setTerminalGrant(result.took.sessionId, result.took.started.grant);
      mapRef.current = result.map;
      setStartedOf(result.map);
    }
    // Sessions that ended are forgotten.
    const live = new Set(sessions.map((s) => s.session_id));
    if ([...mapRef.current.keys()].some((id) => !live.has(id))) {
      mapRef.current = new Map([...mapRef.current].filter(([id]) => live.has(id)));
      setStartedOf(mapRef.current);
    }
  }, [sessions, starting]);

  const expectStarted = useCallback((agent: string, started: StartedRights) => {
    pending.current = { agent, known: new Set(latest.current.map((s) => s.session_id)), started };
  }, []);
  return { startedOf, expectStarted };
}
