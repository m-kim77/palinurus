import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HiddenItem } from '../../src/lib/browser/injected-snapshot';
import { hiddenItems, itemSetKey, pageOf } from '../../src/lib/browser/hidden-items';

const item = (over: Partial<HiddenItem> = {}): HiddenItem => ({ role: 'checkbox', name: 'a', label: 'Yes', reason: 'tiny', rect: { left: 1, top: 2, width: 1, height: 1 }, nearText: 'pick yes', ...over });
const seen = (tabId: number, items: HiddenItem[] | undefined, url = 'https://x.test/event?utm=1#top', more?: number) =>
  hiddenItems.publish(tabId, { url, title: 'Event', ...(items ? { items } : {}), ...(more ? { more } : {}) });

describe('hidden items notice', () => {
  beforeEach(() => hiddenItems.reset());

  it('shows the latest snapshot’s set for the tab, with the origin from the address', () => {
    seen(3, [item(), item({ name: 'b' })]);
    const [card] = hiddenItems.visible();
    expect(card).toMatchObject({ tabId: 3, origin: 'https://x.test', title: 'Event' });
    expect(card.items).toHaveLength(2);
  });

  it('replaces the card when a newer snapshot has a different set, and keeps one card per tab', () => {
    seen(3, [item()]);
    seen(3, [item({ name: 'other' })]);
    expect(hiddenItems.visible()).toHaveLength(1);
    expect(hiddenItems.visible()[0].items[0].name).toBe('other');
  });

  it('takes the card away when a snapshot of that tab has none, or the tab navigates or closes', () => {
    seen(3, [item()]);
    seen(3, undefined);
    expect(hiddenItems.visible()).toEqual([]);
    seen(3, [item()]);
    hiddenItems.clear(3);
    expect(hiddenItems.visible()).toEqual([]);
  });

  it('stays dismissed for the same tab, page and set; a snapshot that moves refs or rects is the same set', () => {
    seen(3, [item({ ref: 4 })]);
    hiddenItems.dismiss(3);
    expect(hiddenItems.visible()).toEqual([]);
    seen(3, [item({ ref: 9, rect: { left: 50, top: 60, width: 1, height: 1 } })], 'https://x.test/event?utm=2');
    expect(hiddenItems.visible()).toEqual([]);
  });

  it('shows again for a different set, another page, or another tab', () => {
    seen(3, [item()]);
    hiddenItems.dismiss(3);
    seen(3, [item(), item({ name: 'new' })]);
    expect(hiddenItems.visible()).toHaveLength(1);
    hiddenItems.dismiss(3);
    seen(3, [item(), item({ name: 'new' })], 'https://x.test/other');
    expect(hiddenItems.visible()).toHaveLength(1);
    hiddenItems.dismiss(3);
    seen(4, [item(), item({ name: 'new' })], 'https://x.test/other');
    expect(hiddenItems.visible().map((c) => c.tabId)).toEqual([4]);
  });

  it('keeps the dismissal when the set goes away and comes back unchanged', () => {
    seen(3, [item()]);
    hiddenItems.dismiss(3);
    seen(3, undefined);
    seen(3, [item()]);
    expect(hiddenItems.visible()).toEqual([]);
  });

  it('tells listeners only when what is visible changes', () => {
    const listener = vi.fn();
    hiddenItems.subscribe(listener);
    seen(3, [item()]);
    seen(3, [item({ ref: 8 })]);
    expect(listener).toHaveBeenCalledTimes(1);
    hiddenItems.dismiss(3);
    expect(listener).toHaveBeenCalledTimes(2);
    seen(3, undefined);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keys a page by origin and path and a set by what the items say, not where they sit', () => {
    expect(pageOf('https://x.test/a/b?q=1#h')).toBe('https://x.test/a/b');
    expect(pageOf('not a url')).toBe('');
    expect(itemSetKey([item({ ref: 1 })], 0)).toBe(itemSetKey([item({ ref: 2, rect: { left: 0, top: 0, width: 9, height: 9 } })], 0));
    expect(itemSetKey([item()], 0)).not.toBe(itemSetKey([item()], 2));
  });

  it('does not show a finding for a page whose address cannot be read', () => {
    seen(3, [item()], 'not a url');
    expect(hiddenItems.visible()).toEqual([]);
  });
});
