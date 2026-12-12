// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { PageSnapshot } from '../../src/lib/browser/injected-snapshot';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
});
const { storageText, readStorageArgs } = await import('../../src/lib/recon/storage');
const { shownConsoleLine } = await import('../../src/lib/browser/console');
const { findElements } = await import('../../src/lib/browser/injected');
const { shownSnapshot } = await import('../../src/lib/mask/snapshot');

const TYPED = 'hunter2typedSecret';
const hideTyped = (s: string) => s.split(TYPED).join('••••');

describe('get_storage hides typed and vault secrets, and credentials in key names', () => {
  const input = {
    cookies: [],
    items: [
      { origin: 'https://shop.test', area: 'local' as const, key: 'draft', value: `note ${TYPED}` },
      { origin: 'https://shop.test', area: 'local' as const, key: 'firebase:authUser:AIzaSyA1234567890abcdefghijklmnopqrstu:[DEFAULT]', value: '{}' },
    ],
    notes: [],
  };

  it('on a masked site', () => {
    const text = storageText(input, readStorageArgs({}), { rawFor: () => false, mask: hideTyped, now: 0, https: true });
    expect(text).not.toContain(TYPED);
    expect(text).not.toContain('AIzaSyA1234567890');
  });

  it('on a site the user opened up, typed secrets still hidden', () => {
    const text = storageText(input, readStorageArgs({}), { rawFor: () => true, mask: hideTyped, now: 0, https: true });
    expect(text).not.toContain(TYPED);
    expect(text).toContain('AIzaSyA1234567890');
  });

  it('a filter that is part of a hidden key name finds nothing', () => {
    const text = storageText(input, readStorageArgs({ filter: 'AIzaSyA12' }), { rawFor: () => false, now: 0, https: true });
    expect(text).toMatch(/^No cookies or storage entries match/);
  });
});

describe('console lines: raw only when the tab is raw too', () => {
  it('a raw script site does not unmask a line logged on a page of another site', () => {
    const e = { id: 1, tabId: 1, at: 0, level: 'error' as const, source: 'console' as const, text: 'token=cnCONSOLEa1b2c3d4', url: 'https://cdn.example.com/lib.js' };
    const ctx = { rawSites: ['cdn.example.com'] };
    expect(shownConsoleLine(e, ctx, 'https://evil.test/').text).not.toContain('cnCONSOLE');
    expect(shownConsoleLine(e, { rawSites: ['cdn.example.com', 'evil.test'] }, 'https://evil.test/').text).toContain('cnCONSOLE');
  });
});

describe('find does not search a password written into a link address', () => {
  it('ignores the user-info part of an href', () => {
    document.body.innerHTML = '<a href="https://admin:cnUSERINFOpw77@host.test/" style="opacity: 1">Admin</a>';
    const link = document.querySelector('a') as HTMLElement;
    link.scrollIntoView = () => {};
    link.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 24, right: 110, bottom: 34, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;
    document.elementFromPoint = () => link;
    expect(findElements('Admin')).toHaveLength(1);
    expect(findElements('cnUSERINFOpw77')).toEqual([]);
  });
});

describe('snapshot title', () => {
  it('is masked like other page text from the address', () => {
    const snap = { url: 'https://shop.test/', title: 'Reset token=cnTITLEa1b2c3d4e5', scrollY: 0, scrollHeight: 1, viewportHeight: 1, viewportWidth: 1, elements: [], omitted: 0, text: '', textTruncated: false } as PageSnapshot;
    expect(shownSnapshot(snap, { rawSites: [] }).title).not.toContain('cnTITLE');
  });
});
