import type { ConsoleEntry, ScriptRun } from '../../../lib/browser/console';

function consecutive<T>(items: readonly T[], same: (a: T, b: T) => boolean) {
  const groups: { item: T; count: number }[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && same(last.item, item)) last.count++;
    else groups.push({ item, count: 1 });
  }
  return groups;
}

export function messageGroups(entries: readonly ConsoleEntry[]) {
  return consecutive(entries, (a, b) =>
    !a.truncated && !b.truncated && a.tabId === b.tabId && a.level === b.level && a.source === b.source &&
    a.text === b.text && a.url === b.url && a.line === b.line && a.actionLabel === b.actionLabel);
}

export function runGroups(runs: readonly ScriptRun[]) {
  return consecutive(runs, (a, b) =>
    a.output !== undefined && a.tabId === b.tabId && a.source === b.source &&
    a.code === b.code && a.failed === b.failed && a.output === b.output);
}
