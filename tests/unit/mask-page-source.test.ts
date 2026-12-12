import { describe, expect, it } from 'vitest';
import type { PageSnapshot } from '../../src/lib/browser/injected-snapshot';
import { maskedPolicy, shown } from '../../src/lib/mask';
import { shownSnapshot } from '../../src/lib/mask/snapshot';
import { maskSourceText } from '../../src/lib/recon/sources';

const P = maskedPolicy({});
const CANARY = 'cnPS4f8a2b9c7d1e';

describe('a page document as a body: secrets written in its scripts and inputs', () => {
  it('hides a value stored under a credential name with setItem', () => {
    const html = `<script>localStorage.setItem('access_token', '${CANARY}');</script>`;
    expect(shown('body', html, P)).not.toContain(CANARY);
    expect(maskSourceText(html)).not.toContain(CANARY.slice(0, 7));
  });

  it('hides the value attribute of a password input', () => {
    const html = `<label>Password <input id="pw" type="password" name="password" value="${CANARY}"></label>`;
    expect(shown('body', html, P)).not.toContain(CANARY);
    expect(shown('body', `<input value='${CANARY}' autocomplete="current-password">`, P)).not.toContain(CANARY);
  });

  it('leaves the value of an ordinary input alone', () => {
    expect(shown('body', '<input name="q" value="shoes">', P)).toContain('value="shoes"');
  });
});

describe('page snapshots for a model', () => {
  const snap: PageSnapshot = {
    url: `https://shop.test/account?access_token=${CANARY}`,
    title: 'Account',
    scrollY: 0,
    scrollHeight: 100,
    viewportHeight: 100,
    viewportWidth: 100,
    elements: [{ ref: 1, role: 'link', name: 'Next', href: `/next?token=${CANARY}&page=2`, inView: true }],
    omitted: 0,
    text: 'Account',
    textTruncated: false,
    forms: [{ action: `https://shop.test/save?sig=${CANARY}`, method: 'post', hidden: [] } as never],
  };

  it('masks the page address, link addresses and form actions', () => {
    const out = JSON.stringify(shownSnapshot(snap, { rawSites: [] }));
    expect(out).not.toContain(CANARY);
    expect(out).toContain('page=2');
  });

  it('keeps them on a site the user opened up, typed secrets still hidden', () => {
    const out = shownSnapshot(snap, { rawSites: ['shop.test'], mask: (s) => s.replace('page=2', 'page=••••') });
    expect(out.url).toContain(CANARY);
    expect(out.elements[0].href).toContain('page=••••');
  });
});
