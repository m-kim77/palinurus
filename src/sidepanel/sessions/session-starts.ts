// What each CLI session of this panel was started with (its project and rights), noted when the start is sent: the helper's
// session list has none of it. The session's start rights also become its folder grant for the panel's file tools, which the
// bridge hands to the session's lane once the lane is proven (lib/files/terminal-grants.ts).
import { useCallback, useEffect, useRef, useState } from 'react';
import { setTerminalGrant } from '../../lib/files/terminal-grants';
import type { LaneGrant } from '../../lib/files/rights';
import type { RunningSessionInfo, SessionRights } from '../../lib/native/protocol';
import { rememberStartedRights } from '../../lib/projects/store';
import type { AppliedProject } from './applied-project';
import { dropCliStarts, loadCliStarts, restoreCliStart, saveCliStart, storedCliStartIds } from './cli-rights-state';

const warn = (what: string) => (e: unknown) => console.warn(`[palinurus] ${what}:`, e instanceof Error ? e.name : typeof e);

export interface StartedRights {
  /** The project's name; absent when the session started without a project. */
  projectName?: string;
  rights: SessionRights;
  /** The panel's own file tools' grant for this session; absent without a project (the lane then keeps the default). */
  grant?: LaneGrant;
  /** The thinking depth the start asked for; absent: the CLI's own default. */
  effort?: string;
  /** The project and levels the user applied; absent without a project. Remembered for the project, and kept for a panel reload, once the session has started. */
  applied?: AppliedProject;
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

/**
 * `ready`: the helper is connected and its session list is the real one, so a stored entry of a session that is not in it
 * belongs to a session that ended while the panel was closed.
 */
export function useSessionStarts(sessions: readonly RunningSessionInfo[], starting: boolean, ready = false): SessionStarts {
  const [startedOf, setStartedOf] = useState<StartedOf>(new Map());
  const mapRef = useRef(startedOf);
  const pending = useRef<PendingStarted | undefined>(undefined);
  const restoring = useRef(new Set<string>());
  const latest = useRef(sessions);
  latest.current = sessions;

  const remember = (map: StartedOf) => {
    mapRef.current = map;
    setStartedOf(map);
  };

  useEffect(() => {
    const result = assignStarted(mapRef.current, sessions, pending.current);
    // A start that is over without a new session (refused, failed) leaves nothing to wait for.
    pending.current = starting ? result.pending : undefined;
    if (result.took) {
      const { sessionId, started } = result.took;
      setTerminalGrant(sessionId, started.grant);
      // The start went through: now its rights are the project's next prefill, and the session's own are kept for a panel reload.
      if (started.applied) rememberStartedRights(started.applied.projectId, started.applied.session.rights).catch(warn('the folder rights could not be remembered'));
      saveCliStart(sessionId, started).catch(warn('the session rights could not be kept for a reload'));
      remember(result.map);
    }
    // Sessions that ended are forgotten.
    const live = new Set(sessions.map((s) => s.session_id));
    const ended = [...mapRef.current.keys()].filter((id) => !live.has(id));
    if (ended.length > 0) {
      remember(new Map([...mapRef.current].filter(([id]) => live.has(id))));
      for (const id of ended) setTerminalGrant(id, undefined);
      dropCliStarts(ended).catch(warn('the ended sessions\' rights could not be dropped'));
    }
    // Sessions this panel did not start (it was reloaded): what they were started with comes back from storage, and their lanes
    // get it again once they prove their terminal id (grantProvenTerminalLane reads the grant set here).
    const unknown = sessions.map((s) => s.session_id).filter((id) => !mapRef.current.has(id) && !restoring.current.has(id) && id !== result.took?.sessionId);
    if (unknown.length > 0) {
      for (const id of unknown) restoring.current.add(id);
      void (async () => {
        const stored = await loadCliStarts(unknown);
        for (const [id, entry] of stored) {
          const started = await restoreCliStart(id, entry);
          if (!started || mapRef.current.has(id)) continue;
          setTerminalGrant(id, started.grant);
          remember(new Map([...mapRef.current, [id, started]]));
        }
      })()
        .catch(warn('the session rights could not be restored'))
        .finally(() => {
          // Ids that have no entry are not asked again; ones that ended are free to come back.
          for (const id of unknown) if (!latest.current.some((s) => s.session_id === id)) restoring.current.delete(id);
        });
    }
    if (ready) {
      void storedCliStartIds().then((ids) => dropCliStarts(ids.filter((id) => !live.has(id)))).catch(warn('the old session rights could not be dropped'));
    }
  }, [sessions, starting, ready]);

  const expectStarted = useCallback((agent: string, started: StartedRights) => {
    pending.current = { agent, known: new Set(latest.current.map((s) => s.session_id)), started };
  }, []);
  return { startedOf, expectStarted };
}
