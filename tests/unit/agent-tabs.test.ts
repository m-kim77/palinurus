import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

type FakeTab = {
  id: number;
  windowId: number;
  groupId: number;
  active?: boolean;
  discarded?: boolean;
  autoDiscardable?: boolean;
};

const tabs = new Map<number, FakeTab>();
const callLog: Array<{ op: string; id: number; arg?: unknown }> = [];
let discardRemapsId = false;
let nextRemapId = 900;

vi.stubGlobal('chrome', {
  tabs: {
    get: async (id: number) => {
      const t = tabs.get(id);
      if (!t) throw new Error(`No tab ${id}`);
      return { ...t };
    },
    query: async (q: { windowId?: number }) =>
      [...tabs.values()].filter((t) => (q.windowId == null ? true : t.windowId === q.windowId)).map((t) => ({ ...t })),
    update: async (id: number, props: { autoDiscardable?: boolean }) => {
      callLog.push({ op: 'update', id, arg: props });
      const t = tabs.get(id);
      if (!t) throw new Error(`No tab ${id}`);
      Object.assign(t, props);
      return { ...t };
    },
    discard: async (id: number) => {
      callLog.push({ op: 'discard', id });
      const t = tabs.get(id);
      if (!t) throw new Error(`No tab ${id}`);
      if (t.active) throw new Error('Cannot discard active tab');
      if (discardRemapsId) {
        const newId = nextRemapId++;
        tabs.delete(id);
        const next: FakeTab = { ...t, id: newId, discarded: true };
        tabs.set(newId, next);
        return { ...next };
      }
      t.discarded = true;
      return { ...t };
    },
    remove: async (id: number) => {
      callLog.push({ op: 'remove', id });
      tabs.delete(id);
    },
    ungroup: async (id: number) => {
      callLog.push({ op: 'ungroup', id });
      const t = tabs.get(id);
      if (t) t.groupId = -1;
    },
  },
});

const {
  AgentTabTracker,
  BACKGROUND_GROUP_COLORS,
  BACKGROUND_GROUP_TITLES,
  IDLE_TAB_DISCARD_MS,
  MAX_AGENT_TABS,
  backgroundGroupLabel,
  formatAgentTabStatus,
  isBackgroundTabMode,
  resolveBackgroundGroupStatus,
} = await import('../../src/lib/browser/agent-tabs');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T12:00:00Z'));
  tabs.clear();
  callLog.length = 0;
  discardRemapsId = false;
  nextRemapId = 900;
  setLang('ko');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('agent-tabs constants and background mode helpers', () => {
  it('defines named constants for 6 concurrent tabs and 5-minute idle discard', () => {
    expect(MAX_AGENT_TABS).toBe(6);
    expect(IDLE_TAB_DISCARD_MS).toBe(5 * 60 * 1000);
  });

  it('maps static background group titles and changes group color on waiting', () => {
    expect(BACKGROUND_GROUP_TITLES).toEqual({
      working: '🤖 Pilot ●',
      waiting: '🤖 Pilot !',
      done: '🤖 Pilot ✓',
    });
    expect(backgroundGroupLabel('working')).toEqual({ title: '🤖 Pilot ●', color: BACKGROUND_GROUP_COLORS.working });
    expect(backgroundGroupLabel('waiting')).toEqual({ title: '🤖 Pilot !', color: BACKGROUND_GROUP_COLORS.waiting });
    expect(backgroundGroupLabel('done')).toEqual({ title: '🤖 Pilot ✓', color: BACKGROUND_GROUP_COLORS.done });
    expect(BACKGROUND_GROUP_COLORS.waiting).not.toBe(BACKGROUND_GROUP_COLORS.working);
    expect(BACKGROUND_GROUP_COLORS.waiting).not.toBe(BACKGROUND_GROUP_COLORS.done);
  });

  it('resolves background group status with priority: waiting > working > done', () => {
    const base = {
      hasWaitingCard: false,
      terminalSession: { session_id: 's1', workspace_id: 'w1', agent: 'claude' },
      terminalActivity: 'busy' as const,
      terminalTaskStatus: 'running' as const,
      terminalExited: false,
      mcpRunning: false,
      browserWaiting: false,
    };
    expect(resolveBackgroundGroupStatus(base)).toBe('working');
    expect(resolveBackgroundGroupStatus({ ...base, hasWaitingCard: true, mcpRunning: true })).toBe('waiting');
    expect(resolveBackgroundGroupStatus({ ...base, browserWaiting: true })).toBe('waiting');
    expect(resolveBackgroundGroupStatus({ ...base, terminalTaskStatus: 'waiting_approval' })).toBe('waiting');
    expect(resolveBackgroundGroupStatus({ ...base, terminalTaskStatus: 'waiting_user_input' })).toBe('waiting');
    expect(resolveBackgroundGroupStatus({ ...base, terminalTaskStatus: 'waiting_browser' })).toBe('waiting');
    expect(resolveBackgroundGroupStatus({ ...base, terminalActivity: 'idle' })).toBe('done');
    expect(resolveBackgroundGroupStatus({ ...base, terminalActivity: 'idle', mcpRunning: true })).toBe('working');
    expect(resolveBackgroundGroupStatus({ ...base, terminalTaskStatus: 'completed' })).toBe('done');
    expect(resolveBackgroundGroupStatus({ ...base, terminalSession: null, terminalActivity: null, terminalExited: true })).toBe('done');
  });

  it('enables background mode only for terminal sessions in background view mode, never for chat', () => {
    expect(
      isBackgroundTabMode({
        terminalEnabled: true,
        viewMode: 'background',
        hasTerminalSession: true,
        hasTerminalExited: false,
        terminalTabActive: true,
        chatActive: false,
      }),
    ).toBe(true);
    // View mode disables background mode
    expect(
      isBackgroundTabMode({
        terminalEnabled: true,
        viewMode: 'view',
        hasTerminalSession: true,
        hasTerminalExited: false,
        terminalTabActive: true,
        chatActive: false,
      }),
    ).toBe(false);
    // Chat running keeps chat behavior in view mode
    expect(
      isBackgroundTabMode({
        terminalEnabled: true,
        viewMode: 'background',
        hasTerminalSession: true,
        hasTerminalExited: false,
        terminalTabActive: false,
        chatActive: true,
      }),
    ).toBe(false);
    // Without a terminal session (regular chat usage), background mode is off
    expect(
      isBackgroundTabMode({
        terminalEnabled: false,
        viewMode: 'background',
        hasTerminalSession: false,
        hasTerminalExited: false,
        terminalTabActive: false,
        chatActive: false,
      }),
    ).toBe(false);
    // Exited terminal session stays in background mode on the Terminal tab so "🤖 Pilot ✓" shows
    expect(
      isBackgroundTabMode({
        terminalEnabled: true,
        viewMode: 'background',
        hasTerminalSession: false,
        hasTerminalExited: true,
        terminalTabActive: true,
        chatActive: false,
      }),
    ).toBe(true);
    // Switching back to Chat after session exit returns to view mode
    expect(
      isBackgroundTabMode({
        terminalEnabled: true,
        viewMode: 'background',
        hasTerminalSession: false,
        hasTerminalExited: true,
        terminalTabActive: false,
        chatActive: false,
      }),
    ).toBe(false);
  });

  it('formats agent tab status text for Korean and English', () => {
    setLang('ko');
    expect(formatAgentTabStatus(3, 6, 1)).toBe('에이전트 탭 3 / 6 (쉬는 탭 1개 비움)');
    expect(formatAgentTabStatus(2, 6, 0)).toBe('에이전트 탭 2 / 6');
    setLang('en');
    expect(formatAgentTabStatus(3, 6, 1)).toBe('Agent tabs 3 / 6 (1 idle discarded)');
    expect(formatAgentTabStatus(2, 6, 0)).toBe('Agent tabs 2 / 6');
  });
});

describe('AgentTabTracker idle discard (5-minute rule)', () => {
  it('re-enables autoDiscardable and calls chrome.tabs.discard after 5 minutes when not running', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: 500, active: true });
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false, autoDiscardable: false });
    let scope = [1, 2];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
    });
    tracker.register(2);

    // Just under 5 minutes: not discarded yet
    await vi.advanceTimersByTimeAsync(IDLE_TAB_DISCARD_MS - 1000);
    expect(callLog).toEqual([]);
    expect(tracker.getSnapshot()).toMatchObject({ count: 1, max: 6, discardedCount: 0 });

    // Cross the 5-minute threshold: autoDiscardable re-enabled BEFORE discard
    await vi.advanceTimersByTimeAsync(1000);
    expect(callLog).toEqual([
      { op: 'update', id: 2, arg: { autoDiscardable: true } },
      { op: 'discard', id: 2 },
    ]);
    expect(tracker.getSnapshot()).toMatchObject({ count: 1, max: 6, discardedCount: 1 });
    tracker.dispose();
  });

  it('does NOT discard idle tabs while a run is active, and discards once idle after the run ends', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: 500, active: true });
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false, autoDiscardable: false });
    let scope = [1, 2];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
    });
    tracker.register(2);
    tracker.setRunning(true);

    // 10 minutes pass while running: must NOT discard
    await vi.advanceTimersByTimeAsync(IDLE_TAB_DISCARD_MS * 2);
    expect(callLog).toEqual([]);
    expect(tracker.getSnapshot().discardedCount).toBe(0);

    // Run ends: now that 5+ minutes have elapsed since last use, idle sweep discards tab 2
    tracker.setRunning(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(callLog).toEqual([
      { op: 'update', id: 2, arg: { autoDiscardable: true } },
      { op: 'discard', id: 2 },
    ]);
    expect(tracker.getSnapshot().discardedCount).toBe(1);
    tracker.dispose();
  });

  it('resets the 5-minute timer when a tab is touched or reloaded', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: 500, active: true });
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false });
    let scope = [1, 2];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
    });
    tracker.register(2);

    // 4 minutes pass, then tab 2 is touched
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    tracker.touch(2);

    // Another 4 minutes pass (8 min total, 4 min since touch): still not discarded
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(callLog).toEqual([]);

    // 1 more minute (5 min since touch): discarded
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(callLog.map((c) => c.op)).toEqual(['update', 'discard']);
    expect(tracker.getSnapshot().discardedCount).toBe(1);

    // Tab reloaded (discarded -> false): discardedCount drops back to 0
    tracker.handleTabUpdated(2, { discarded: false });
    expect(tracker.getSnapshot().discardedCount).toBe(0);
    tracker.dispose();
  });

  it('tracks replaced tab IDs when chrome.tabs.discard assigns a new tab ID', async () => {
    discardRemapsId = true;
    tabs.set(1, { id: 1, windowId: 10, groupId: 500, active: true });
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false });
    let scope = [1, 2];
    const replaced: Array<[number, number]> = [];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
      onTabReplaced: (oldId, newId) => replaced.push([oldId, newId]),
    });
    tracker.register(2);

    await vi.advanceTimersByTimeAsync(IDLE_TAB_DISCARD_MS);
    expect(replaced).toEqual([[2, 900]]);
    expect(scope).toEqual([1, 900]);
    expect(tracker.getSnapshot()).toMatchObject({ ids: [900], count: 1, discardedCount: 1 });
    tracker.dispose();
  });

  it('calls onBeforeDiscard before discarding an idle tab', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: 500, active: true });
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false });
    let scope = [1, 2];
    const beforeDiscard = vi.fn(async (id: number) => {
      callLog.push({ op: 'beforeDiscard', id });
    });
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
      onBeforeDiscard: beforeDiscard,
    });
    tracker.register(2);

    await vi.advanceTimersByTimeAsync(IDLE_TAB_DISCARD_MS);
    expect(callLog.map((c) => c.op)).toEqual(['beforeDiscard', 'update', 'discard']);
    tracker.dispose();
  });

  it('skips active agent tabs during idle discard and discards them 5 minutes after user leaves them', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: -1, active: false });
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: true });
    let scope = [1, 2];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
    });
    tracker.register(2);

    await vi.advanceTimersByTimeAsync(IDLE_TAB_DISCARD_MS);
    expect(callLog).toEqual([]);

    // User switches away to tab 1
    tabs.get(2)!.active = false;
    tabs.get(1)!.active = true;
    tracker.handleTabActivated(1);

    await vi.advanceTimersByTimeAsync(IDLE_TAB_DISCARD_MS);
    expect(callLog.map((c) => c.op)).toEqual(['update', 'discard']);
    tracker.dispose();
  });
});

describe('AgentTabTracker cleanup and last-tab exception', () => {
  it('closes only agent-opened (closable) tabs and leaves user-picked tabs open', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: 500, active: true }); // user tab
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false }); // agent tab
    tabs.set(3, { id: 3, windowId: 10, groupId: 500, active: false }); // agent tab
    let scope = [1, 2, 3];
    const removed: number[] = [];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
      onTabRemoved: (id) => removed.push(id),
    });
    tracker.register(2);
    tracker.register(3);

    const result = await tracker.cleanup();
    expect(result).toEqual({ closed: [2, 3], ungrouped: [] });
    expect(tabs.has(1)).toBe(true);
    expect(tabs.has(2)).toBe(false);
    expect(tabs.has(3)).toBe(false);
    expect(scope).toEqual([1]);
    expect(removed).toEqual([2, 3]);
    expect(tracker.getSnapshot()).toMatchObject({ count: 0, discardedCount: 0 });
    tracker.dispose();
  });

  it('does NOT close the last remaining tab; ungroups it instead (last-tab exception)', async () => {
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false });
    tabs.set(3, { id: 3, windowId: 10, groupId: 500, active: false });
    let scope = [2, 3]; // only agent tabs remain in scope
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
    });
    tracker.register(2);
    tracker.register(3);

    const result = await tracker.cleanup();
    expect(result).toEqual({ closed: [2], ungrouped: [3] });
    expect(tabs.has(2)).toBe(false);
    expect(tabs.has(3)).toBe(true);
    expect(tabs.get(3)!.groupId).toBe(-1);
    expect(scope).toEqual([]);
    expect(tracker.getSnapshot()).toMatchObject({ count: 0, discardedCount: 0 });
    tracker.dispose();
  });

  it('ungroups without closing when only one agent tab exists in scope', async () => {
    tabs.set(1, { id: 1, windowId: 10, groupId: -1, active: true }); // outside scope
    tabs.set(2, { id: 2, windowId: 10, groupId: 500, active: false }); // sole tab in scope
    let scope = [2];
    const tracker = new AgentTabTracker({
      getScopeIds: () => scope,
      setScopeIds: (ids) => {
        scope = ids;
      },
    });
    tracker.register(2);

    const result = await tracker.cleanup();
    expect(result).toEqual({ closed: [], ungrouped: [2] });
    expect(tabs.has(2)).toBe(true);
    expect(tabs.get(2)!.groupId).toBe(-1);
    expect(scope).toEqual([]);
    tracker.dispose();
  });
});
