// The CLI sessions as the session tab row shows them (session-screen §2, ws4-plan D5). Pure.
import type { LaneColor } from '../../lib/lane';
import type { DetectedAgent, RunningSessionInfo } from '../../lib/native/protocol';
import type { ExitedSessionInfo } from '../terminal';
import type { SessionTabItem } from './SessionTabs';
import { orderSessions, sessionDot, sessionStatus, statusLabel, type SessionFacts } from './model';

/** The tab id of the ended session restored from storage, which has no helper id. */
export const RESTORED_TAB_ID = 'restored';

const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
const COLORS: readonly LaneColor[] = ['blue', 'purple', 'orange', 'green', 'cyan', 'pink', 'yellow', 'grey'];

export const tabIdOf = (helperId: string): string => helperId || RESTORED_TAB_ID;
export const helperIdOf = (tabId: string): string => (tabId === RESTORED_TAB_ID ? '' : tabId);

/** An id keeps its colour: the same id always gives the same one. */
export function colorOf(id: string): LaneColor {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

export interface CliTabInput {
  running: readonly RunningSessionInfo[];
  ended: readonly ExitedSessionInfo[];
  agents: readonly DetectedAgent[];
  waitingIds: readonly string[];
  /** The lane of a session, once it is known (its first confirmed call): the tab group's colour and the number the store gave it. */
  laneOf?: (sessionId: string) => { color: LaneColor; number: number } | undefined;
  /**
   * The name of the account a session runs on, only for an account that is not the CLI's own login (that is named by the CLI).
   * Given the helper's session id, which is '' for the ended session restored from storage.
   */
  accountNameOf?: (sessionId: string, agent: string) => string | undefined;
}

export interface CliTab extends SessionTabItem {
  facts: SessionFacts;
  ended: boolean;
}

/** A session needs the user when the helper holds one of its MCP calls (an approval). It is busy while its CLI prints; idle once it is quiet. */
export function cliFacts(s: RunningSessionInfo, waiting: boolean): SessionFacts {
  return {
    activity: (s.activity ?? 'busy') === 'busy' ? 'running' : 'idle',
    pending: waiting ? [{ id: `wait-${s.session_id}`, kind: 'approval' }] : [],
    done: false,
  };
}

/**
 * Running sessions then ended ones, each named "Codex ①". A session whose lane is known takes the lane's colour
 * (it is the colour of its tab group) and number; one without a lane gets a colour of its own and its place
 * among the tabs of the same CLI.
 */
export function cliTabs(i: CliTabInput): CliTab[] {
  const items = [
    ...i.running.map((s) => ({ id: s.session_id, agent: s.agent, workspace: s.workspace_id, ended: false, facts: cliFacts(s, i.waitingIds.includes(s.session_id)) })),
    ...i.ended.map((e) => ({ id: e.session_id, agent: e.agent, workspace: e.workspace_id, ended: true, facts: { activity: 'idle', pending: [], done: true } as SessionFacts })),
  ];
  const seen = new Map<string, number>();
  return items.map((it) => {
    const accountName = i.accountNameOf?.(it.id, it.agent);
    const base = accountName ?? i.agents.find((a) => a.id === it.agent)?.name ?? it.agent;
    // Numbers count the sessions that show the same name; an account's name is its own, so a lane's number (which counts the CLI's sessions) is not used for it.
    const place = (seen.get(base) ?? 0) + 1;
    seen.set(base, place);
    const lane = it.id ? i.laneOf?.(it.id) : undefined;
    const n = (accountName ? undefined : lane?.number) ?? place;
    const status = statusLabel(sessionStatus(it.facts));
    return {
      id: tabIdOf(it.id),
      name: `${base} ${CIRCLED[n - 1] ?? n}`,
      color: lane?.color ?? colorOf(it.id || it.workspace),
      dot: sessionDot(it.facts),
      status,
      facts: it.facts,
      ended: it.ended,
    };
  });
}

/** The ▾ list: sessions that wait for the user first. */
export function allSessions(tabs: readonly CliTab[]): CliTab[] {
  return orderSessions(tabs.map((t) => ({ ...t, ...t.facts })));
}

/** The sessions as the ＋ menu counts them (the account each runs on comes from `session-accounts`). */
export { openSessionsOf as openCliSessions } from './session-accounts';
