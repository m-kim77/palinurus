/**
 * The central tab owner table (workspaces §4): per tab id the owning lane and an ownership
 * version that grows with every change of owner. Immutable: each operation returns the new table.
 */
import { assignAlias, noAliases, parseAlias, tabForAlias, transferAlias, aliasText, type AliasMap } from './aliases';
import type { LaneId, Step, TabId } from './types';

export interface TabEntry {
  /** Unset once released: the tab is open but no lane's. */
  readonly lane?: LaneId;
  readonly version: number;
}

export interface OwnerTable {
  readonly tabs: ReadonlyMap<TabId, TabEntry>;
  /**
   * The last version handed out, for every tab. Versions come from this one counter, so they only
   * grow: a tab id that comes back after it was closed never restarts at 1.
   */
  readonly clock: number;
  readonly aliases: ReadonlyMap<LaneId, AliasMap>;
}

export const emptyTable: OwnerTable = { tabs: new Map(), aliases: new Map(), clock: 0 };

export interface Ownership {
  readonly lane: LaneId;
  readonly version: number;
}

export type ClaimOutcome =
  | { readonly ok: true; readonly version: number; readonly changed: boolean }
  | { readonly ok: false; readonly reason: 'owned'; readonly owner: LaneId };

export interface MoveOutcome {
  /** The owner before, whose runs and approvals for the tab the caller must cancel. Unset when nothing changed. */
  readonly from?: LaneId;
  readonly version: number;
  readonly changed: boolean;
}

export interface GoneOutcome {
  readonly owner?: LaneId;
  /** The owner has no tab left: its run stops and waits (§4). */
  readonly lastTabGone: boolean;
}

export type ReplaceOutcome = GoneOutcome & {
  readonly replaced: boolean;
  /** The replacement's version, and the one the old tab had; set when replaced. */
  readonly version?: number;
  readonly previousVersion?: number;
};

const aliasesOf = (t: OwnerTable, lane: LaneId): AliasMap => t.aliases.get(lane) ?? noAliases;

function withEntry(t: OwnerTable, tab: TabId, e: TabEntry): OwnerTable {
  const tabs = new Map(t.tabs);
  tabs.set(tab, e);
  return { ...t, tabs };
}

function withAliases(t: OwnerTable, lane: LaneId, map: AliasMap): OwnerTable {
  const aliases = new Map(t.aliases);
  aliases.set(lane, map);
  return { ...t, aliases };
}

function withoutTab(t: OwnerTable, tab: TabId): OwnerTable {
  const tabs = new Map(t.tabs);
  tabs.delete(tab);
  return { ...t, tabs };
}

export function ownerOf(t: OwnerTable, tab: TabId): LaneId | undefined {
  return t.tabs.get(tab)?.lane;
}

/** The tab's current version; 0 for a tab never seen. */
export function versionOf(t: OwnerTable, tab: TabId): number {
  return t.tabs.get(tab)?.version ?? 0;
}

export function ownershipOf(t: OwnerTable, tab: TabId): Ownership | undefined {
  const e = t.tabs.get(tab);
  return e?.lane ? { lane: e.lane, version: e.version } : undefined;
}

/** The lane's tabs in alias order (T1 first). */
export function tabsOf(t: OwnerTable, lane: LaneId): TabId[] {
  const aliases = aliasesOf(t, lane);
  const mine = [...t.tabs].filter(([, e]) => e.lane === lane).map(([tab]) => tab);
  return mine.sort((a, b) => (aliases.get(a) ?? 0) - (aliases.get(b) ?? 0));
}

/** "T1" → the tab id, only if the lane still owns that tab; another lane's alias or tab never resolves. */
export function resolveAlias(t: OwnerTable, lane: LaneId, text: string): TabId | undefined {
  const n = parseAlias(text);
  if (n == null) return undefined;
  const tab = tabForAlias(aliasesOf(t, lane), n);
  return tab != null && ownerOf(t, tab) === lane ? tab : undefined;
}

/** Every alias number the lane has handed out, also for tabs it no longer has: numbers are never reused. */
export function laneAliases(t: OwnerTable, lane: LaneId): AliasMap {
  return aliasesOf(t, lane);
}

/** "T1" for a tab the lane owns. */
export function aliasOf(t: OwnerTable, lane: LaneId, tab: TabId): string | undefined {
  const n = aliasesOf(t, lane).get(tab);
  return n != null && ownerOf(t, tab) === lane ? aliasText(n) : undefined;
}

/** The table with the next version taken; the version is `clock` of the result. */
const tick = (t: OwnerTable): OwnerTable => ({ ...t, clock: t.clock + 1 });

function give(t: OwnerTable, lane: LaneId, tab: TabId): OwnerTable {
  const ticked = tick(t);
  return withAliases(withEntry(ticked, tab, { lane, version: ticked.clock }), lane, assignAlias(aliasesOf(t, lane), tab));
}

/** Takes an unowned tab for the lane. Refused if another lane owns it; the owner is unchanged. */
export function claimTab(t: OwnerTable, lane: LaneId, tab: TabId): Step<OwnerTable, ClaimOutcome> {
  const cur = t.tabs.get(tab);
  if (cur?.lane === lane) return { state: t, result: { ok: true, version: cur.version, changed: false } };
  if (cur?.lane !== undefined) return { state: t, result: { ok: false, reason: 'owned', owner: cur.lane } };
  const next = give(t, lane, tab);
  return { state: next, result: { ok: true, version: next.clock, changed: true } };
}

/** The owner lets go of the tab. Only the owner can. */
export function releaseTab(t: OwnerTable, lane: LaneId, tab: TabId): Step<OwnerTable, boolean> {
  const cur = t.tabs.get(tab);
  if (cur?.lane !== lane) return { state: t, result: false };
  const ticked = tick(t);
  return { state: withEntry(ticked, tab, { version: ticked.clock }), result: true };
}

/** Gives the tab to `to`, whoever has it; the version grows and the old owner is reported. */
export function moveTab(t: OwnerTable, tab: TabId, to: LaneId): Step<OwnerTable, MoveOutcome> {
  const cur = t.tabs.get(tab);
  if (cur?.lane === to) return { state: t, result: { version: cur.version, changed: false } };
  const from = cur?.lane;
  const next = give(t, to, tab);
  return { state: next, result: { ...(from ? { from } : {}), version: next.clock, changed: true } };
}

function gone(t: OwnerTable, owner: LaneId | undefined): GoneOutcome {
  if (!owner) return { lastTabGone: false };
  return { owner, lastTabGone: tabsOf(t, owner).length === 0 };
}

/** The tab was closed: it leaves the table. */
export function closeTab(t: OwnerTable, tab: TabId): Step<OwnerTable, GoneOutcome> {
  const owner = ownerOf(t, tab);
  const next = withoutTab(t, tab);
  return { state: next, result: gone(next, owner) };
}

/** Chrome swapped the tab for another id: the owner keeps it, under the same alias, with a newer version. */
export function replaceTab(t: OwnerTable, oldTab: TabId, newTab: TabId): Step<OwnerTable, ReplaceOutcome> {
  const cur = t.tabs.get(oldTab);
  const target = t.tabs.get(newTab);
  const owner = cur?.lane;
  if (!cur || !owner || (target?.lane !== undefined && target.lane !== owner)) {
    const closed = closeTab(t, oldTab);
    return { state: closed.state, result: { ...closed.result, replaced: false } };
  }
  const ticked = tick(t);
  const swapped = withEntry(withoutTab(ticked, oldTab), newTab, { lane: owner, version: ticked.clock });
  const next = withAliases(swapped, owner, transferAlias(aliasesOf(t, owner), oldTab, newTab));
  return { state: next, result: { owner, replaced: true, lastTabGone: false, version: ticked.clock, previousVersion: cur.version } };
}

/** The lane's alias of `from` goes to `to`, for a tab that comes back to the lane under a new id. */
export function inheritAlias(t: OwnerTable, lane: LaneId, from: TabId, to: TabId): OwnerTable {
  const map = aliasesOf(t, lane);
  const next = transferAlias(map, from, to);
  return next === map ? t : withAliases(t, lane, next);
}

/** A lane ended: its tabs are released (and stay open), its aliases go. The result is the tabs released. */
export function dropLane(t: OwnerTable, lane: LaneId): Step<OwnerTable, TabId[]> {
  const mine = tabsOf(t, lane);
  const tabs = new Map(t.tabs);
  let clock = t.clock;
  for (const tab of mine) tabs.set(tab, { version: ++clock });
  const aliases = new Map(t.aliases);
  aliases.delete(lane);
  return { state: { tabs, aliases, clock }, result: mine };
}
