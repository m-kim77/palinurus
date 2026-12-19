/**
 * Tabs that are slow or need the user (workspaces §5.2, §5.3): one entry per tab, shown by the panel
 * and, while it is `blocking`, refusing more actions on that tab until a state recheck. An entry is
 * only ever removed by the action that made it (its token) or by a recheck, so a late result of an
 * old action cannot clear what a newer action found.
 */
import { readTabState, type TabCondition, type TabIssueKind } from './tab-state';

export interface TabIssue {
  tabId: number;
  /** T2 */
  alias: string;
  /** The workspace the tab's run belongs to, if any. */
  lane?: string;
  /** The session's name, for the card ("Claude Code ①"). */
  owner?: string;
  kind: TabIssueKind;
  /** What the run was doing there, e.g. "화면 읽는 중". */
  step: string;
  since: number;
  /** More actions on the tab are refused until `recheck` clears it. */
  blocking: boolean;
  token: number;
}

type Listener = () => void;

let seq = 1;
let issues: ReadonlyMap<number, TabIssue> = new Map();
const listeners = new Set<Listener>();

function replaceAll(next: Map<number, TabIssue>): void {
  issues = next;
  for (const l of [...listeners]) l();
}

export const tabHealth = {
  /** A token for one action: only it may clear what it set. */
  token(): number {
    return seq++;
  },

  all(): readonly TabIssue[] {
    return [...issues.values()];
  },

  get(tabId: number): TabIssue | undefined {
    return issues.get(tabId);
  },

  isBlocked(tabId: number): boolean {
    return issues.get(tabId)?.blocking === true;
  },

  set(issue: TabIssue): void {
    replaceAll(new Map(issues).set(issue.tabId, issue));
  },

  /** Removes the entry only if it still is the one `token` made. */
  clearIf(tabId: number, token: number): void {
    if (issues.get(tabId)?.token !== token) return;
    const next = new Map(issues);
    next.delete(tabId);
    replaceAll(next);
  },

  clear(tabId: number): void {
    if (!issues.has(tabId)) return;
    const next = new Map(issues);
    next.delete(tabId);
    replaceAll(next);
  },

  /** Chrome swapped the tab for another in the same workspace: the entry follows. */
  move(oldId: number, newId: number): void {
    const issue = issues.get(oldId);
    if (!issue) return;
    const next = new Map(issues);
    next.delete(oldId);
    next.set(newId, { ...issue, tabId: newId });
    replaceAll(next);
  },

  /** Entries whose tab ended up gone with a run: all of a workspace's. */
  clearLane(lane: string): void {
    const next = new Map([...issues].filter(([, i]) => i.lane !== lane));
    if (next.size !== issues.size) replaceAll(next);
  },

  subscribe(l: Listener): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },

  /**
   * 상태 다시 확인: reads the tab's state from Chrome and nothing else (no reload, no page call, no
   * resend). A tab that is fine again is let go; one still frozen or discarded keeps its entry, updated.
   */
  async recheck(tabId: number, now: () => number = Date.now): Promise<TabCondition> {
    const issue = issues.get(tabId);
    const state = await readTabState(tabId);
    const current = issues.get(tabId);
    if (!issue || current?.token !== issue.token) return state.condition;
    if (state.condition === 'ready' || state.condition === 'closed') tabHealth.clear(tabId);
    else if (state.condition === 'frozen' || state.condition === 'discarded') tabHealth.set({ ...issue, kind: state.condition, blocking: true, since: issue.kind === state.condition ? issue.since : now() });
    return state.condition;
  },

  /** A tab event (discarded or frozen changed): a tab that waited for Chrome alone is rechecked; a timed-out one waits for the user. */
  async onTabChanged(tabId: number): Promise<void> {
    const kind = issues.get(tabId)?.kind;
    if (kind === 'frozen' || kind === 'discarded') await tabHealth.recheck(tabId);
  },

  reset(): void {
    issues = new Map();
    listeners.clear();
  },
};
