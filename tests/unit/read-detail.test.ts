import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});

const { DETAIL_LIMITS, parsePageDetail, resolveDetail, snapshotOptions } = await import('../../src/lib/read/detail');
const { formatSnapshot } = await import('../../src/lib/browser/format');
const { maskSnapshotCredentials, looksLikeCredential } = await import('../../src/lib/read/credentials');
const { normalizeSettings } = await import('../../src/lib/settings-store');
const { mergeImportedSettingsWithReview } = await import('../../src/lib/settings-backup');
const { executeTool } = await import('../../src/lib/agent/tools');
type PageSnapshot = import('../../src/lib/browser/injected').PageSnapshot;
type BrowserController = import('../../src/lib/browser/actions').BrowserController;

const base: PageSnapshot = {
  url: 'https://shop.test/cart',
  title: 'Cart',
  scrollY: 0,
  scrollHeight: 800,
  viewportHeight: 800,
  viewportWidth: 1200,
  elements: [{ ref: 1, role: 'button', name: 'Pay', inView: true }],
  omitted: 0,
  text: 'Your cart',
  textTruncated: false,
};

describe('detail levels', () => {
  it('keeps the numbers of each level in one table', () => {
    expect(DETAIL_LIMITS.compact).toMatchObject({ maxElements: 80, maxOffscreen: 20, maxText: 1000, extras: false, htmlBudget: 4000 });
    expect(DETAIL_LIMITS.standard).toMatchObject({ maxElements: 150, maxOffscreen: 40, maxText: 2500, extras: false, htmlBudget: 12000 });
    expect(DETAIL_LIMITS.full).toMatchObject({ maxElements: 400, maxOffscreen: 150, maxText: 8000, extras: true, htmlBudget: 40000 });
  });

  it('passes standard to the page exactly as before, and asks for the extras only at full', () => {
    expect(snapshotOptions('standard')).toEqual({ maxElements: 150, maxOffscreen: 40, maxText: 2500 });
    expect(snapshotOptions('compact')).toEqual({ maxElements: 80, maxOffscreen: 20, maxText: 1000 });
    expect(snapshotOptions('full')).toEqual({ maxElements: 400, maxOffscreen: 150, maxText: 8000, extras: true });
  });

  it('reads a level from a model argument or a setting, falling back to standard', () => {
    expect(parsePageDetail(' Full ')).toBe('full');
    expect(parsePageDetail('huge')).toBeUndefined();
    expect(parsePageDetail(3)).toBeUndefined();
    expect(resolveDetail(undefined, undefined)).toBe('standard');
    expect(resolveDetail(undefined, 'compact')).toBe('compact');
    expect(resolveDetail('full', 'compact')).toBe('full');
    expect(resolveDetail('nonsense', 'compact')).toBe('compact');
  });

  it('is a setting that survives storage and a backup import, and drops a wrong value', () => {
    expect(normalizeSettings({ pageDetail: 'compact' }).pageDetail).toBe('compact');
    expect(normalizeSettings({ pageDetail: 'everything' }).pageDetail).toBeUndefined();
    const current = normalizeSettings({});
    expect(mergeImportedSettingsWithReview(current, { pageDetail: 'full' }).safeMerged.pageDetail).toBe('full');
  });
});

describe('extras of the full snapshot', () => {
  const full: PageSnapshot = {
    ...base,
    elements: [{ ref: 1, role: 'textbox', name: 'q', hint: 'id=search name=q data-testid=search-box', inView: true }],
    outline: [
      { level: 1, text: 'Shop' },
      { level: 2, text: 'Products' },
      { level: 3, text: 'Shoes' },
    ],
    tables: [{ rows: 4, cols: 3, headers: ['Name', 'Price', 'Stock'] }],
    forms: [{ action: 'https://shop.test/checkout', method: 'POST', hidden: [{ name: 'step', value: '2' }] }],
  };

  it('adds the heading outline, tables and forms as their own sections', () => {
    const text = formatSnapshot(full);
    expect(text).toContain('[1] textbox "q" {id=search name=q data-testid=search-box}');
    expect(text).toContain('Headings:\nh1 Shop\n  h2 Products\n    h3 Shoes');
    expect(text).toContain('Tables:\ntable 1: 4 rows × 3 columns; headers: Name | Price | Stock');
    expect(text).toContain('Forms:\nform 1: POST https://shop.test/checkout; hidden inputs: step="2"');
    // The sections come before the visible text, which stays the snapshot's last part.
    expect(text.indexOf('Forms:')).toBeLessThan(text.indexOf('Visible text'));
  });

  it('says so when the page has none of them', () => {
    const text = formatSnapshot({ ...base, outline: [], tables: [], forms: [] });
    expect(text).toContain('Headings: (none)');
    expect(text).toContain('Tables: (none)');
    expect(text).toContain('Forms: (none)');
  });

  it('leaves the standard snapshot without any of these sections', () => {
    const text = formatSnapshot(base);
    expect(text).not.toMatch(/Headings|Tables|Forms/);
  });
});

describe('credential masking', () => {
  it('recognizes names that look like credentials', () => {
    for (const n of ['csrf_token', 'X-XSRF-TOKEN', 'authenticity_token', 'apiKey', 'api-key', 'session_id', 'nonce', 'client_secret', 'password', 'data-auth', 'access_key']) {
      expect(looksLikeCredential(n), n).toBe(true);
    }
    for (const n of ['author', 'keyboard', 'monkey', 'step', 'aria-keyshortcuts', 'class', 'href']) {
      expect(looksLikeCredential(n), n).toBe(false);
    }
  });

  it('hides the values of hidden inputs in the forms section unless the site is opened up', () => {
    const s: PageSnapshot = { ...base, forms: [{ action: '/x', method: 'POST', hidden: [{ name: 'csrf', value: 'abc123' }, { name: 'step', value: '2' }] }] };
    const masked = maskSnapshotCredentials(s, { reveal: false });
    expect(masked.forms![0].hidden).toEqual([
      { name: 'csrf', value: '••••' },
      { name: 'step', value: '••••' },
    ]);
    expect(s.forms![0].hidden[0].value).toBe('abc123');
    expect(maskSnapshotCredentials(s, { reveal: true })).toBe(s);
    expect(maskSnapshotCredentials(base, { reveal: false })).toBe(base);
  });

  it('masks vault secrets in a revealed value before cutting it to 120 characters', () => {
    const long = 'SECRETVALUE' + 'x'.repeat(300);
    const s: PageSnapshot = { ...base, forms: [{ action: '/x', method: 'POST', hidden: [{ name: 'state', value: long }] }] };
    const out = maskSnapshotCredentials(s, { reveal: true, mask: (v) => v.replaceAll('SECRETVALUE', '[hidden]') });
    expect(out.forms![0].hidden[0].value).toMatch(/^\[hidden\]x+…\(\+\d+ chars\)$/);
    expect(out.forms![0].hidden[0].value.startsWith('[hidden]' + 'x'.repeat(112) + '…')).toBe(true);
  });

  it('hides credential-like data-* values in full-level element hints', () => {
    const s: PageSnapshot = { ...base, elements: [{ ref: 1, role: 'button', name: 'Go', hint: 'id=go data-csrf=abc123 data-row=4', inView: true }] };
    expect(maskSnapshotCredentials(s, { reveal: false }).elements[0].hint).toBe('id=go data-csrf=•••• data-row=4');
    expect(maskSnapshotCredentials(s, { reveal: true })).toBe(s);
  });

  it('hides the whole of a quoted hint value with spaces, not only its first word', () => {
    const s: PageSnapshot = { ...base, elements: [{ ref: 1, role: 'button', name: 'Go', hint: 'data-token="Bearer abc.def" data-row=4', inView: true }] };
    expect(maskSnapshotCredentials(s, { reveal: false }).elements[0].hint).toBe('data-token=•••• data-row=4');
  });

  it('hides credential values in a form action address unless the site is opened up', () => {
    const s: PageSnapshot = { ...base, forms: [{ action: 'https://shop.test/pay?user=ann&token=abc123', method: 'POST', hidden: [] }] };
    expect(maskSnapshotCredentials(s, { reveal: false }).forms![0].action).toBe('https://shop.test/pay?user=ann&token=••••');
    expect(maskSnapshotCredentials(s, { reveal: true })).toBe(s);
  });
});

describe('get_page detail and the changed-lines baseline', () => {
  function pageBrowser() {
    const asked: Record<string, unknown>[] = [];
    const b = {
      tabId: 3,
      tab: async () => ({ id: 3, url: base.url }),
      settle: async () => {},
      scroll: async () => 'Scrolled down 400px',
      snapshot: async (opts: Record<string, unknown> = {}) => {
        asked.push(opts);
        return opts.extras ? { ...base, outline: [{ level: 1, text: 'Cart' }], tables: [], forms: [] } : base;
      },
    } as unknown as BrowserController;
    return { b, asked };
  }

  it('lets one get_page call ask for another level than the setting', async () => {
    const { b, asked } = pageBrowser();
    const out = await executeTool('get_page', { detail: 'full' }, { browser: b, folders: [], vision: false, pageDetail: 'compact' });
    expect(asked[0]).toMatchObject({ maxElements: 400, extras: true });
    expect(out.text).toContain('Headings:\nh1 Cart');
    await executeTool('get_page', {}, { browser: b, folders: [], vision: false, pageDetail: 'compact' });
    expect(asked[1]).toMatchObject({ maxElements: 80, maxText: 1000 });
  });

  it('says which levels there are when get_page is given one it does not know', async () => {
    const { b, asked } = pageBrowser();
    const out = await executeTool('get_page', { detail: 'high' }, { browser: b, folders: [], vision: false });
    expect(asked[0]).toMatchObject({ maxElements: 150 });
    expect(out.text).toMatch(/detail must be compact, standard or full/);
  });

  it('masks secrets before cutting values when the browser has only snapshotText', async () => {
    const seen: unknown[][] = [];
    const b = { tabId: 3, tab: async () => ({ id: 3, url: base.url }), snapshotText: async (...args: unknown[]) => (seen.push(args), 'URL: https://shop.test/') } as unknown as BrowserController;
    await executeTool('get_page', {}, { browser: b, folders: [], vision: false, activeSecrets: new Set(['s3cret-value']) });
    expect(typeof seen[0][2]).toBe('function');
  });

  it('sends a whole snapshot after an action when a get_page of another level came in between', async () => {
    const { b } = pageBrowser();
    const ctx = { browser: b, folders: [], vision: false, memo: {}, pageDetail: 'standard' as const };
    expect((await executeTool('scroll', { direction: 'down' }, ctx)).text).toContain('<page_snapshot>');
    expect((await executeTool('scroll', { direction: 'down' }, ctx)).text).toContain('<page_changes>');
    await executeTool('get_page', { detail: 'full' }, ctx);
    // The model now holds the full snapshot, whose refs were numbered for 400 elements: no diff against the older one.
    const after = await executeTool('scroll', { direction: 'down' }, ctx);
    expect(after.text).toContain('<page_snapshot>');
    expect(after.text).not.toContain('Headings:');
    expect((await executeTool('scroll', { direction: 'down' }, ctx)).text).toContain('<page_changes>');
  });
});
