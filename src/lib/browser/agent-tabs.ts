/**
 * Agent tab policy, background mode static status labels, idle tab discarding, and batch cleanup.
 *
 * Design baseline (docs/design/0.1.3-cli-terminal.ko.md, Section 4.4 & Chapter 10 #26-#29):
 *   - Concurrent agent-opened (closable) tab limit: MAX_AGENT_TABS (6)
 *   - Idle agent-opened tabs unused for IDLE_TAB_DISCARD_MS (5 minutes) while not running
 *     have autoDiscardable re-enabled and are discarded via chrome.tabs.discard
 *   - Background mode static tab group labels: "🤖 Pilot ●" / "🤖 Pilot !" / "🤖 Pilot ✓"
 *   - Cleanup closes only agent-opened (closable) tabs and ungroups instead of closing the last remaining tab
 */
import type { GroupColor } from '../activity/brand';
import { t } from '../i18n';
import type { ActivityState, RunningSessionInfo, TaskStatus } from '../native/protocol';
import type { TerminalViewMode } from '../settings-store';
import { GROUP_TITLE } from './tabgroup';
import { tabGuard } from './tab-guard';

/** Maximum number of agent-opened (closable) tabs allowed concurrently (Design #27). */
export const MAX_AGENT_TABS = 6;

/** Idle duration before an unused agent-opened tab is discarded when not running (Design #28). */
export const IDLE_TAB_DISCARD_MS = 5 * 60 * 1000;

export type BackgroundGroupStatus = 'working' | 'waiting' | 'done';

/** Static tab group titles in background mode; updated only on state transitions (no blinking). */
export const BACKGROUND_GROUP_TITLES: Record<BackgroundGroupStatus, string> = {
  working: `${GROUP_TITLE} ●`,
  waiting: `${GROUP_TITLE} !`,
  done: `${GROUP_TITLE} ✓`,
};

/** Tab group colors in background mode; waiting switches to a distinct warning color. */
export const BACKGROUND_GROUP_COLORS: Record<BackgroundGroupStatus, GroupColor> = {
  working: 'purple',
  waiting: 'yellow',
  done: 'green',
};

export function backgroundGroupLabel(status: BackgroundGroupStatus): { title: string; color: GroupColor } {
  return { title: BACKGROUND_GROUP_TITLES[status], color: BACKGROUND_GROUP_COLORS[status] };
}

export interface BackgroundStatusInput {
  hasWaitingCard: boolean;
  terminalSession: RunningSessionInfo | null;
  terminalActivity: ActivityState | null;
  terminalTaskStatus: TaskStatus | null;
  terminalExited: boolean;
  mcpRunning: boolean;
  browserWaiting?: boolean;
}

/** Resolves the static background tab group status: waiting > working > done. */
export function resolveBackgroundGroupStatus(input: BackgroundStatusInput): BackgroundGroupStatus {
  if (
    input.hasWaitingCard ||
    input.browserWaiting ||
    input.terminalTaskStatus === 'waiting_approval' ||
    input.terminalTaskStatus === 'waiting_user_input' ||
    input.terminalTaskStatus === 'waiting_browser'
  ) {
    return 'waiting';
  }
  if (input.mcpRunning) {
    return 'working';
  }
  if (!input.terminalSession && input.terminalExited) {
    return 'done';
  }
  if (input.terminalTaskStatus === 'completed') {
    return 'done';
  }
  if (input.terminalActivity === 'idle') {
    return 'done';
  }
  return 'working';
}

export interface BackgroundModeInput {
  terminalEnabled: boolean;
  viewMode: TerminalViewMode;
  hasTerminalSession: boolean;
  hasTerminalExited: boolean;
  terminalTabActive: boolean;
  chatActive: boolean;
}

/**
 * True when background tab mode should govern the panel's tab group.
 * Chat runs and non-terminal sessions always retain view mode behavior.
 */
export function isBackgroundTabMode(input: BackgroundModeInput): boolean {
  if (!input.terminalEnabled || input.viewMode !== 'background') return false;
  if (input.chatActive) return false;
  if (input.hasTerminalSession) return true;
  return input.hasTerminalExited && input.terminalTabActive;
}

/** Formats the terminal header summary, e.g. "에이전트 탭 3 / 6 (쉬는 탭 1개 비움)". */
export function formatAgentTabStatus(count: number, max: number, discarded: number): string {
  if (discarded > 0) {
    return t(
      `에이전트 탭 ${count} / ${max} (쉬는 탭 ${discarded}개 비움)`,
      `Agent tabs ${count} / ${max} (${discarded} idle discarded)`,
    );
  }
  return t(`에이전트 탭 ${count} / ${max}`, `Agent tabs ${count} / ${max}`);
}

export interface AgentTabSnapshot {
  ids: number[];
  count: number;
  max: number;
  discardedCount: number;
}

export interface CleanupResult {
  closed: number[];
  ungrouped: number[];
}

export interface AgentTabTrackerOptions {
  maxTabs?: number;
  idleDiscardMs?: number;
  getScopeIds: () => number[];
  setScopeIds: (ids: number[]) => void;
  onBeforeDiscard?: (tabId: number) => Promise<void>;
  onTabRemoved?: (tabId: number) => void;
  onTabReplaced?: (oldId: number, newId: number) => void;
  /** A run needs the tab now (also while it waits for an approval or help): never discarded. Default: the tab is held by the tab guard. */
  isInUse?: (tabId: number) => boolean;
  now?: () => number;
}

interface TrackedTabEntry {
  lastUsedAt: number;
  discarded: boolean;
  deferredBecauseActive: boolean;
}

/**
 * Tracks agent-opened (closable) tabs in the current session, discards idle tabs after
 * IDLE_TAB_DISCARD_MS while not running, and cleans them up safely (never closing the last tab).
 */
export class AgentTabTracker {
  private readonly maxTabs: number;
  private readonly idleDiscardMs: number;
  private readonly now: () => number;
  private readonly tracked = new Map<number, TrackedTabEntry>();
  private readonly listeners = new Set<(snap: AgentTabSnapshot) => void>();
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly opts: AgentTabTrackerOptions) {
    this.maxTabs = opts.maxTabs ?? MAX_AGENT_TABS;
    this.idleDiscardMs = opts.idleDiscardMs ?? IDLE_TAB_DISCARD_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  getSnapshot(): AgentTabSnapshot {
    const ids = [...this.tracked.keys()];
    let discardedCount = 0;
    for (const entry of this.tracked.values()) {
      if (entry.discarded) discardedCount += 1;
    }
    return {
      ids,
      count: ids.length,
      max: this.maxTabs,
      discardedCount,
    };
  }

  subscribe(fn: (snap: AgentTabSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  register(tabId: number): void {
    if (this.disposed) return;
    this.tracked.set(tabId, {
      lastUsedAt: this.now(),
      discarded: false,
      deferredBecauseActive: false,
    });
    this.scheduleNextSweep();
    this.emit();
  }

  touch(tabId: number): void {
    const entry = this.tracked.get(tabId);
    if (!entry) return;
    const wasDiscarded = entry.discarded;
    entry.lastUsedAt = this.now();
    entry.discarded = false;
    entry.deferredBecauseActive = false;
    this.scheduleNextSweep();
    if (wasDiscarded) this.emit();
  }

  unregister(tabId: number): void {
    if (!this.tracked.delete(tabId)) return;
    this.scheduleNextSweep();
    this.emit();
  }

  setRunning(running: boolean): void {
    if (this.running === running) return;
    this.running = running;
    if (running) {
      this.clearTimer();
    } else {
      this.scheduleNextSweep();
    }
  }

  handleTabRemoved(tabId: number): void {
    if (!this.tracked.delete(tabId)) return;
    this.opts.onTabRemoved?.(tabId);
    this.scheduleNextSweep();
    this.emit();
  }

  handleTabReplaced(addedId: number, removedId: number): void {
    const entry = this.tracked.get(removedId);
    if (!entry) return;
    this.tracked.delete(removedId);
    this.tracked.set(addedId, entry);
    this.opts.onTabReplaced?.(removedId, addedId);
    this.scheduleNextSweep();
    this.emit();
  }

  handleTabUpdated(tabId: number, info: { discarded?: boolean }): void {
    if (info.discarded === undefined) return;
    const entry = this.tracked.get(tabId);
    if (!entry) return;
    const changed = entry.discarded !== info.discarded;
    entry.discarded = info.discarded;
    if (!info.discarded) {
      entry.lastUsedAt = this.now();
      entry.deferredBecauseActive = false;
    }
    this.scheduleNextSweep();
    if (changed) this.emit();
  }

  handleTabActivated(activeTabId: number): void {
    const now = this.now();
    if (this.tracked.has(activeTabId)) {
      this.touch(activeTabId);
      return;
    }
    let rearmed = false;
    for (const entry of this.tracked.values()) {
      if (entry.deferredBecauseActive) {
        entry.deferredBecauseActive = false;
        entry.lastUsedAt = now;
        rearmed = true;
      }
    }
    if (rearmed) this.scheduleNextSweep();
  }

  /** Sweeps tracked tabs that have been idle for >= idleDiscardMs while not running. */
  async discardIdleNow(): Promise<number[]> {
    this.clearTimer();
    if (this.disposed || this.running) return [];

    const discardedIds: number[] = [];
    let changed = false;
    const currentNow = this.now();

    for (const [id, entry] of [...this.tracked.entries()]) {
      if (this.disposed || this.running) break;
      if (entry.discarded || entry.deferredBecauseActive) continue;
      if (currentNow - entry.lastUsedAt < this.idleDiscardMs) continue;
      if (this.inUse(id)) continue;

      const tab = await chrome.tabs.get(id).catch(() => null);
      if (this.disposed || this.running) break;
      if (!tab) {
        this.tracked.delete(id);
        this.opts.onTabRemoved?.(id);
        changed = true;
        continue;
      }
      if (tab.active) {
        entry.deferredBecauseActive = true;
        continue;
      }
      if (tab.discarded) {
        entry.discarded = true;
        changed = true;
        continue;
      }

      if (this.opts.onBeforeDiscard) {
        await this.opts.onBeforeDiscard(id).catch(() => {});
      }
      if (this.disposed || this.running) break;

      // A run may have taken the tab while the awaits above ran: checked again right before the discard.
      if (this.inUse(id)) continue;
      await chrome.tabs.update(id, { autoDiscardable: true }).catch(() => {});
      if (this.disposed || this.running) break;
      if (this.inUse(id)) {
        await chrome.tabs.update(id, { autoDiscardable: false }).catch(() => {});
        continue;
      }

      const result = await chrome.tabs.discard?.(id).catch(() => undefined);
      if (!result) continue;

      const finalId = result.id ?? id;
      if (finalId !== id) {
        this.tracked.delete(id);
        this.tracked.set(finalId, { ...entry, discarded: true, deferredBecauseActive: false });
        const scope = this.opts.getScopeIds();
        if (scope.includes(id)) {
          this.opts.setScopeIds(scope.map((x) => (x === id ? finalId : x)));
        }
        this.opts.onTabReplaced?.(id, finalId);
      } else {
        entry.discarded = true;
        entry.deferredBecauseActive = false;
      }
      discardedIds.push(finalId);
      changed = true;
    }

    this.scheduleNextSweep();
    if (changed) this.emit();
    return discardedIds;
  }

  /**
   * Closes all tracked agent-opened (closable) tabs.
   * Never closes the last remaining tab in scope (or in its window): ungroups it instead.
   */
  async cleanup(): Promise<CleanupResult> {
    const targets = [...this.tracked.keys()];
    if (targets.length === 0) return { closed: [], ungrouped: [] };

    let remainingScope = [...this.opts.getScopeIds()];
    const closed: number[] = [];
    const ungrouped: number[] = [];

    for (const id of targets) {
      this.tracked.delete(id);
      this.opts.onTabRemoved?.(id);

      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) {
        remainingScope = remainingScope.filter((x) => x !== id);
        continue;
      }

      const isLastInScope = remainingScope.length <= 1 && remainingScope.includes(id);
      const windowTabs =
        tab.windowId != null ? await chrome.tabs.query({ windowId: tab.windowId }).catch(() => null) : null;
      const isLastInWindow = windowTabs != null && windowTabs.length <= 1;

      remainingScope = remainingScope.filter((x) => x !== id);

      if (isLastInScope || isLastInWindow) {
        if (tab.groupId == null || tab.groupId >= 0) {
          await chrome.tabs.ungroup?.(id).catch(() => {});
        }
        ungrouped.push(id);
      } else {
        await chrome.tabs.remove(id).catch(() => {});
        closed.push(id);
      }
    }

    this.opts.setScopeIds(remainingScope);
    this.scheduleNextSweep();
    this.emit();
    return { closed, ungrouped };
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.listeners.clear();
  }

  private inUse(tabId: number): boolean {
    return (this.opts.isInUse ?? ((id: number) => tabGuard.isGuarded(id)))(tabId);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleNextSweep(): void {
    this.clearTimer();
    if (this.disposed || this.running) return;

    let earliestDue = Infinity;
    for (const entry of this.tracked.values()) {
      if (entry.discarded || entry.deferredBecauseActive) continue;
      const due = entry.lastUsedAt + this.idleDiscardMs;
      if (due < earliestDue) earliestDue = due;
    }
    if (!Number.isFinite(earliestDue)) return;

    const delay = Math.max(0, earliestDue - this.now());
    this.timer = setTimeout(() => {
      void this.discardIdleNow();
    }, delay);
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }
}
