import { describe, expect, it, vi } from 'vitest';

type Handler = (source: { tabId?: number }, method: string, params: unknown) => void;
const debugHandlers: Handler[] = [];
const onCreated: ((tab: chrome.tabs.Tab) => void)[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: (h: Handler) => debugHandlers.push(h) }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}) },
  tabs: {
    query: async () => [],
    update: async () => ({}),
    remove: async () => {},
    onActivated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onCreated: { addListener: (h: (tab: chrome.tabs.Tab) => void) => onCreated.push(h) },
  },
});
const { newTabs } = await import('../../src/lib/browser/newtabs');
const { dialogs } = await import('../../src/lib/browser/dialogs');
const { masksMissingFor, missingOnTab, missingPersonalIds } = await import('../../src/lib/vault/personal');

const windowOpen = (opener: number, url: string) => debugHandlers.forEach((h) => h({ tabId: opener }, 'Page.windowOpen', { url }));
const created = (id: number, url: string, openerTabId?: number) => onCreated.forEach((h) => h({ id, windowId: 1, active: false, pendingUrl: url, ...(openerTabId != null ? { openerTabId } : {}) } as chrome.tabs.Tab));

describe('a tab a page opens', () => {
  it('goes to the run whose tab opened it, also when two runs open the same address', () => {
    const a = vi.fn();
    const b = vi.fn();
    const ownerA = {};
    const ownerB = {};
    newTabs.begin(1, a, { ownOpener: true, owner: ownerA });
    newTabs.begin(2, b, { ownOpener: true, owner: ownerB });
    windowOpen(1, 'https://x.test/popup');
    windowOpen(2, 'https://x.test/popup');
    created(11, 'https://x.test/popup', 2);
    created(12, 'https://x.test/popup', 1);
    expect(b).toHaveBeenCalledWith(11);
    expect(a).toHaveBeenCalledWith(12);
    newTabs.end(1, ownerA);
    newTabs.end(2, ownerB);
  });

  it('is left unclaimed rather than given to whoever asked first when two owners are at work', async () => {
    vi.useFakeTimers();
    const a = vi.fn();
    const b = vi.fn();
    const ownerA = {};
    const ownerB = {};
    newTabs.begin(21, a, { owner: ownerA });
    newTabs.begin(22, b, { owner: ownerB });
    windowOpen(21, 'https://x.test/one');
    // Redirected, so the address does not match, and Chrome names no opener that asked.
    created(31, 'https://x.test/two', 99);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    newTabs.end(21, ownerA);
    newTabs.end(22, ownerB);
    vi.useRealTimers();
  });

  it('is matched by elimination while only one owner is at work', async () => {
    vi.useFakeTimers();
    const a = vi.fn();
    const owner = {};
    newTabs.begin(41, a, { owner });
    windowOpen(41, 'https://x.test/one');
    created(51, 'https://x.test/redirected', 99);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a).toHaveBeenCalledWith(51);
    newTabs.end(41, owner);
    vi.useRealTimers();
  });
});

describe('dialogs on a tab two runs share', () => {
  it('stay answered until the last run ends', () => {
    dialogs.begin(61);
    dialogs.begin(61);
    dialogs.setAccept(61, true);
    dialogs.end(61);
    // Still watched: the second run's accept flag is not thrown away with the first.
    dialogs.setAccept(61, false);
    expect(dialogs.takeNotes(61, { rawSites: [] } as never)).toEqual([]);
    dialogs.end(61);
    expect(dialogs.takeNotes(61, { rawSites: [] } as never)).toEqual([]);
  });
});

describe('masks that could not be restored', () => {
  it('hold back only the runs of the tab that failed, while an entry of unknown scope holds back all', () => {
    missingPersonalIds.clear();
    missingPersonalIds.add(missingOnTab(5));
    expect(masksMissingFor([5, 6])).toBe(true);
    expect(masksMissingFor([6, 7])).toBe(false);
    missingPersonalIds.add('unknown');
    expect(masksMissingFor([6, 7])).toBe(true);
    missingPersonalIds.clear();
    expect(masksMissingFor([5])).toBe(false);
  });
});
