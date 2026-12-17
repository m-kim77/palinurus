import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async () => ({}) },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});
const { TabScope } = await import('../../src/lib/browser/tabscope');
const { currentTabAlias } = await import('../../src/sidepanel/bridge-delegate');

describe('the tab an approval card of a delegated run names', () => {
  it('is the tab the run works in now, not the lane’s first tab', () => {
    const scope = new TabScope([10, 11], 10, new Map([[10, 1], [11, 2]]));
    const first = () => 'T1';
    expect(currentTabAlias(scope, first)).toBe('T1');

    // The run opens / switches to its second tab and asks for a risky click there.
    scope.switchTo(11);

    expect(currentTabAlias(scope, first)).toBe('T2');
  });

  it('uses the fallback only when the run’s scope is not known', () => {
    expect(currentTabAlias(undefined, () => 'T1')).toBe('T1');
  });
});
