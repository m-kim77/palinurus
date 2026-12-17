// The CLI sessions as the session tab row shows them (session-screen §2, ws4-plan D5). Pure.
import type { LaneColor } from '../../lib/lane';
import type { DetectedAgent, RunningSessionInfo } from '../../lib/native/protocol';
import type { ExitedSessionInfo } from '../terminal';
import type { SessionTabItem } from './SessionTabs';
import { orderSessions, sessionDot, sessionStatus, statusLabel, type SessionFacts } from './model';
import { defaultAccountId, type OpenSession } from './newSessionCandidates';
import type { AccountCli } from '../../lib/accounts';

/** The tab id of the ended session restored from storage, which has no helper id. */
export const RESTORED_TAB_ID = 'restored';

const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
const COLORS: readonly LaneColor[] = ['blue', 'purple', 'orange', 'green', 'cyan', 'pink', 'yellow', 'grey'];

export const tabIdOf = (helperId: string): string => helperId || RESTORED_TAB_ID;
export const helperIdOf = (tabId: string): string => (tabId === RESTORED_TAB_ID ? '' : tabId);

/** A workspace keeps its colour: the same id always gives the same one. */
export function colorOf(workspaceId: string): LaneColor {
  let h = 0;
  for (const ch of workspaceId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

export interface CliTabInput {
  running: readonly RunningSessionInfo[];
  ended: readonly ExitedSessionInfo[];
  agents: readonly DetectedAgent[];
  waitingIds: readonly string[];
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

/** Running sessions then ended ones, each named "Codex ①" by its place among the tabs of the same CLI. */
export function cliTabs(i: CliTabInput): CliTab[] {
  const items = [
    ...i.running.map((s) => ({ id: s.session_id, agent: s.agent, workspace: s.workspace_id, ended: false, facts: cliFacts(s, i.waitingIds.includes(s.session_id)) })),
    ...i.ended.map((e) => ({ id: e.session_id, agent: e.agent, workspace: e.workspace_id, ended: true, facts: { activity: 'idle', pending: [], done: true } as SessionFacts })),
  ];
  const seen = new Map<string, number>();
  return items.map((it) => {
    const n = (seen.get(it.agent) ?? 0) + 1;
    seen.set(it.agent, n);
    const base = i.agents.find((a) => a.id === it.agent)?.name ?? it.agent;
    const status = statusLabel(sessionStatus(it.facts));
    return {
      id: tabIdOf(it.id),
      name: `${base} ${CIRCLED[n - 1] ?? n}`,
      color: colorOf(it.workspace),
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

/** The sessions as the ＋ menu counts them: every CLI session sits on its CLI's default account (the helper takes no account yet). */
export function openCliSessions(running: readonly RunningSessionInfo[]): OpenSession[] {
  return running.map((s) => ({ kind: 'cli', accountId: defaultAccountId(s.agent as AccountCli) }));
}
