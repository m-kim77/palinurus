import { describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
let failTabs = false;
vi.stubGlobal('chrome', {
  tabs: {
    get: vi.fn(async (id: number) => {
      if (failTabs) throw new Error('No tab with id');
      return { id, windowId: 42 };
    }),
    update: vi.fn(async (id: number, props: object) => void calls.push(`tab ${id} ${JSON.stringify(props)}`)),
  },
  windows: { update: vi.fn(async (id: number, props: object) => void calls.push(`window ${id} ${JSON.stringify(props)}`)) },
});
const { bringTabToFront } = await import('../../src/lib/browser/focus');

describe('bringTabToFront', () => {
  it('shows the tab in its window and puts that window on top', async () => {
    calls.length = 0;
    expect(await bringTabToFront(7)).toBe(true);
    expect(calls).toEqual(['tab 7 {"active":true}', 'window 42 {"focused":true}']);
  });

  it('says false, and throws nothing, when the tab is gone', async () => {
    failTabs = true;
    expect(await bringTabToFront(7)).toBe(false);
    failTabs = false;
  });
});
