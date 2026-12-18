/**
 * list_tabs of an MCP session, answered beside the action queue and the workspace lock (workspaces
 * §5.3): a stuck action in the session never holds it up. Only the session's own assigned tabs, from
 * Chrome's tab info; nothing is pruned, switched or run in a page.
 */
import { t } from '../lib/i18n';
import type { MaskContext } from '../lib/mask';
import type { ToolOutput } from '../lib/agent/tools';
import { readTabList } from '../lib/browser/tab-list';
import { aliasFor, TabScope } from '../lib/browser/tabscope';

export interface ListTabsInput {
  /** The tabs the session's workspace holds now (empty before its first browser call). */
  ids: readonly number[];
  /** The workspace's T-numbers; read only (a copy is numbered for tabs not yet named). */
  aliases: ReadonlyMap<number, number>;
  current?: number;
  mask: MaskContext;
  timeoutMs?: number;
}

export async function listTabsOutput(input: ListTabsInput): Promise<ToolOutput> {
  if (!input.ids.length) {
    return { text: t('아직 배정된 탭이 없습니다. 첫 브라우저 조작(get_page, navigate, open_tab 등)에서 탭이 배정됩니다.', 'You have no tabs yet. Your first browser call (get_page, navigate, open_tab…) is given one.') };
  }
  const aliases = new Map(input.aliases);
  const tabs = await readTabList({ ids: input.ids, alias: (id) => aliasFor(aliases, id), current: input.current ?? input.ids[0], timeoutMs: input.timeoutMs });
  return { text: `Your tabs (the only ones you can use):\n${TabScope.describe(tabs, input.mask)}` };
}
