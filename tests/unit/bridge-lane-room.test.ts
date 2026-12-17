import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', { runtime: { id: 'ext' }, tabs: {} });
const { reserveAgentTab, tabLimitReached } = await import('../../src/sidepanel/bridge-lane');
const { MAX_AGENT_TABS } = await import('../../src/lib/browser/agent-tabs');

const snap = (count: number) => ({ ids: [], count, max: MAX_AGENT_TABS, discardedCount: 0 });

describe('a session\'s first blank tab counts against the agent-tab limit', () => {
  it('fits while agent tabs are under the limit', () => {
    const slot = reserveAgentTab(snap(MAX_AGENT_TABS - 1));
    expect(slot.ok).toBe(true);
    if (slot.ok) slot.release();
    const none = reserveAgentTab(undefined);
    expect(none.ok).toBe(true);
    if (none.ok) none.release();
  });

  it('is refused with the limit message once the limit is reached', () => {
    expect(reserveAgentTab(snap(MAX_AGENT_TABS))).toEqual({ ok: false, error: tabLimitReached(MAX_AGENT_TABS) });
    expect(tabLimitReached(MAX_AGENT_TABS)).toContain(`Agent tab limit reached (${MAX_AGENT_TABS} tabs open)`);
  });

  it('gives the last slot to one of two calls that start together, and takes it back on release', () => {
    const first = reserveAgentTab(snap(MAX_AGENT_TABS - 1));
    const second = reserveAgentTab(snap(MAX_AGENT_TABS - 1));
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, error: tabLimitReached(MAX_AGENT_TABS) });
    if (first.ok) first.release();
    if (first.ok) first.release();
    const third = reserveAgentTab(snap(MAX_AGENT_TABS - 1));
    expect(third.ok).toBe(true);
    if (third.ok) third.release();
  });
});
