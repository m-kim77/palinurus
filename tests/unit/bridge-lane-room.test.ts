import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', { runtime: { id: 'ext' }, tabs: {} });
const { agentTabRoom, tabLimitReached } = await import('../../src/sidepanel/bridge-lane');
const { MAX_AGENT_TABS } = await import('../../src/lib/browser/agent-tabs');

const snap = (count: number) => ({ ids: [], count, max: MAX_AGENT_TABS, discardedCount: 0 });

describe('a session\'s first blank tab counts against the agent-tab limit', () => {
  it('fits while agent tabs are under the limit', () => {
    expect(agentTabRoom(snap(MAX_AGENT_TABS - 1))).toEqual({ ok: true });
    expect(agentTabRoom(undefined)).toEqual({ ok: true });
  });

  it('is refused with the limit message once the limit is reached', () => {
    expect(agentTabRoom(snap(MAX_AGENT_TABS))).toEqual({ ok: false, error: tabLimitReached(MAX_AGENT_TABS) });
    expect(tabLimitReached(MAX_AGENT_TABS)).toContain(`Agent tab limit reached (${MAX_AGENT_TABS} tabs open)`);
  });
});
