/**
 * The cards of slow and stuck tabs (workspaces §5.3, session screen §3.2): one per entry of the tab
 * health list, kept in step with it. The card's buttons only look (탭 보기 goes to the tab when pressed,
 * 상태 다시 확인 re-reads the state); 중지 always stays.
 */
import type { LaneId } from '../lib/lane';
import { tabHealth, type TabIssue } from '../lib/browser/tab-health';
import { t } from '../lib/i18n';
import { issueMessage } from '../lib/browser/tab-state';
import type { CardQueue } from './card-queue';
import { laneCard } from './bridge-pending';
import type { PanelLanes } from './lanes';

export interface TabSlowPending {
  issue: TabIssue;
  /** Moves to the tab; only when the user pressed the button. */
  view: () => void;
  /** Re-reads the tab's state. Never reloads, resends or runs anything in the page. */
  recheck: () => void;
  /** Stops the session's running calls. */
  stop: () => void;
}

/** "T2 · 화면 읽는 중 · 12초" while a tab is slow; the sentence of its state when it needs the user. */
export function slowLine(issue: TabIssue, now: number): string {
  if (issue.kind !== 'slow' && issue.kind !== 'unconfirmed') return issueMessage(issue.kind, issue.alias);
  const seconds = Math.max(0, Math.floor((now - issue.since) / 1000));
  return [issue.alias, issue.step, t(`${seconds}초`, `${seconds}s`)].filter(Boolean).join(' · ');
}

export interface TabSlowDeps {
  cards: CardQueue;
  stop: (lane: LaneId) => void;
  goTo: (tabId: number) => void;
  /** The lanes, so a tab that needs the user turns its workspace's tab group red like other help cards. */
  lanes?: () => PanelLanes;
}

const cardId = (tabId: number) => `tab-health#${tabId}`;

/** Needs the user (not just slow): the card counts as waiting on its lane. */
const needsUser = (issue: TabIssue) => issue.kind !== 'slow';

interface Shown {
  /** Whose card and in which form: when it changes the slot is closed and a new one opened. */
  key: string;
  show: (card: TabSlowPending | null) => void;
}

/** Shows a card for every entry of the tab health list and takes it away when the entry goes. Returns how to stop. */
export function followTabHealth(deps: TabSlowDeps): () => void {
  const shown = new Map<number, Shown>();
  const open = (issue: TabIssue): ((card: TabSlowPending | null) => void) => {
    const id = cardId(issue.tabId);
    const slot = deps.cards.slot<'tabslow'>(id, 'tabslow', { label: issue.owner ?? issue.alias, ...(issue.lane ? { lane: issue.lane } : {}) });
    return issue.lane && needsUser(issue) && deps.lanes ? laneCard(deps.lanes(), issue.lane, 'help', id, slot) : slot;
  };
  const sync = () => {
    const now = new Set<number>();
    for (const issue of tabHealth.all()) {
      now.add(issue.tabId);
      const key = [issue.lane, issue.owner ?? issue.alias, needsUser(issue)].join('|');
      let entry = shown.get(issue.tabId);
      if (entry && entry.key !== key) {
        entry.show(null);
        entry = undefined;
      }
      if (!entry) shown.set(issue.tabId, (entry = { key, show: open(issue) }));
      entry.show({ issue, view: () => deps.goTo(issue.tabId), recheck: () => void tabHealth.recheck(issue.tabId), stop: () => issue.lane && deps.stop(issue.lane) });
    }
    for (const [tabId, entry] of [...shown]) {
      if (now.has(tabId)) continue;
      entry.show(null);
      shown.delete(tabId);
    }
  };
  sync();
  const off = tabHealth.subscribe(sync);
  return () => {
    off();
    for (const entry of shown.values()) entry.show(null);
    shown.clear();
  };
}
