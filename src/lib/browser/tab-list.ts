/**
 * list_tabs without the action queue (workspaces §5.3): the session's own assigned tabs, read from
 * Chrome's tab info only (no page script), nothing pruned, nothing switched. A tab Chrome does not
 * answer for in time stays in the list marked "checking".
 */
import type { ScopeTab } from './tabscope';

export const TAB_LOOKUP_MS = 1500;

export interface TabListInput {
  ids: readonly number[];
  alias: (id: number) => string;
  current?: number;
  timeoutMs?: number;
}

const LATE = Symbol('late');

export async function readTabList(input: TabListInput): Promise<ScopeTab[]> {
  const limit = input.timeoutMs ?? TAB_LOOKUP_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), limit);
  });
  try {
    return await Promise.all(
      input.ids.map(async (id): Promise<ScopeTab> => {
        const base = { id, alias: input.alias(id), current: id === input.current };
        const tab = await Promise.race([Promise.resolve().then(() => chrome.tabs.get(id)).catch(() => null), deadline]);
        if (tab === LATE) return { ...base, title: '', url: '', checking: true };
        if (!tab) return { ...base, title: '', url: '', closed: true };
        return { ...base, title: tab.title ?? '', url: tab.url ?? tab.pendingUrl ?? '' };
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}
