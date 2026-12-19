/**
 * What Chrome's own tab information says about a tab a run needs (workspaces §5.2): read in the
 * panel, never from the page. `active: false` or a minimized window say nothing about being frozen.
 */
import { t } from '../i18n';

export type TabCondition =
  /** Gone (or the lookup failed): the owner and replacement checks of §5.2 decide, not this module. */
  | 'closed'
  /** Released from memory: opening it may reload the page. */
  | 'discarded'
  /** Frozen by Chrome: no page call can answer. */
  | 'frozen'
  | 'loading'
  | 'ready';

export interface TabState {
  condition: TabCondition;
  /** Chrome reported `frozen` at all; without it a frozen tab cannot be told from a slow one. */
  frozenKnown: boolean;
}

type TabInfo = Partial<Pick<chrome.tabs.Tab, 'discarded' | 'status'>> & { frozen?: boolean };

/** The state in a tab's Chrome info, first matching row of the §5.2 table. */
export function classifyTab(tab: TabInfo | null | undefined): TabState {
  if (!tab) return { condition: 'closed', frozenKnown: false };
  const frozenKnown = typeof tab.frozen === 'boolean';
  if (tab.discarded) return { condition: 'discarded', frozenKnown };
  if (tab.frozen === true) return { condition: 'frozen', frozenKnown };
  if (tab.status === 'loading') return { condition: 'loading', frozenKnown };
  return { condition: 'ready', frozenKnown };
}

/** Reads the tab's state from Chrome; a failed lookup counts as closed. */
export async function readTabState(tabId: number): Promise<TabState> {
  return classifyTab(await chrome.tabs.get(tabId).catch(() => null));
}

/** What the help card and the tool result say for a tab that needs the user (§5.2, §5.3). */
export type TabIssueKind = 'slow' | 'frozen' | 'discarded' | 'unconfirmed' | 'timeout';

export const ACTION_TIMEOUT_SECONDS = 30;

/** The sentence for the user: "T2가 일시정지됐습니다". */
export function issueMessage(kind: TabIssueKind, alias: string): string {
  switch (kind) {
    case 'frozen':
      return t(`${alias}가 일시정지됐습니다`, `${alias} is paused`);
    case 'discarded':
      return t(`${alias}를 열면 페이지가 다시 로드될 수 있습니다`, `Opening ${alias} may reload the page`);
    case 'timeout':
      return t(`${alias}에서 ${ACTION_TIMEOUT_SECONDS}초 동안 응답이 없습니다. 제출 여부를 확인해 주세요.`, `${alias} did not answer for ${ACTION_TIMEOUT_SECONDS} seconds. Please check whether it was submitted.`);
    case 'unconfirmed':
    case 'slow':
      return t(`${alias} 응답 대기 중`, `Waiting for ${alias} to answer`);
  }
}

/** The issue a slow tab's state means, or none when the tab simply answers late (`slow`/`unconfirmed`). */
export function issueOf(state: TabState): TabIssueKind {
  if (state.condition === 'discarded') return 'discarded';
  if (state.condition === 'frozen') return 'frozen';
  return state.frozenKnown ? 'slow' : 'unconfirmed';
}
