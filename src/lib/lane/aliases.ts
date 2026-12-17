/** T1, T2… for the model, per lane (workspaces §4): numbers are handed out in order and never reused. */
import type { TabId } from './types';

/** A lane's aliases: tab id → n of "T<n>". */
export type AliasMap = ReadonlyMap<TabId, number>;

export const noAliases: AliasMap = new Map();

export function aliasText(n: number): string {
  return `T${n}`;
}

/** The n of "T3", or undefined if the text is not an alias. */
export function parseAlias(text: string): number | undefined {
  const m = /^T([1-9]\d*)$/i.exec(text.trim());
  return m ? Number(m[1]) : undefined;
}

/** The map with a number for the tab; the same tab keeps its number. */
export function assignAlias(map: AliasMap, tab: TabId): AliasMap {
  if (map.has(tab)) return map;
  const next = new Map(map);
  next.set(tab, Math.max(0, ...map.values()) + 1);
  return next;
}

export function tabForAlias(map: AliasMap, n: number): TabId | undefined {
  for (const [tab, x] of map) if (x === n) return tab;
  return undefined;
}

/** A replacement tab takes the old tab's number (unless it has one already). */
export function transferAlias(map: AliasMap, from: TabId, to: TabId): AliasMap {
  const n = map.get(from);
  if (n == null || map.has(to)) return map;
  const next = new Map(map);
  next.delete(from);
  next.set(to, n);
  return next;
}
