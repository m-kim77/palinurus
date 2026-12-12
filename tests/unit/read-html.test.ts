import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});

const { getHtmlArgs, GET_HTML } = await import('../../src/lib/read/limits');
const { renderHtml, fitHtml, shareBudget } = await import('../../src/lib/read/html-render');
const { maskHtmlTree } = await import('../../src/lib/read/html-tree');
const { executeTool } = await import('../../src/lib/agent/tools');
const { READ_ONLY, getToolDefs } = await import('../../src/lib/agent/tool-defs');
const { describeCall } = await import('../../src/lib/agent/tool-labels');
type HtmlNode = import('../../src/lib/read/html-tree').HtmlNode;
type HtmlElement = import('../../src/lib/read/html-tree').HtmlElement;
type HtmlItem = import('../../src/lib/read/html-tree').HtmlItem;
type BrowserController = import('../../src/lib/browser/actions').BrowserController;

const text = (t: string, length = t.length): HtmlNode => ({ kind: 'text', text: t, length });
function el(tag: string, attrs: Record<string, string> = {}, children: HtmlNode[] = [], extra: Partial<HtmlElement> = {}): HtmlElement {
  const a = Object.entries(attrs).map(([name, value]) => ({ name, value, length: value.length }));
  return { kind: 'element', tag, attrs: a, children, childCount: children.length, inner: 10 * children.length, ...extra };
}

describe('get_html arguments', () => {
  it('takes 1–30 refs, up 0–5, depth 2 by default and at most 10, and max_chars no larger than the budget', () => {
    expect(getHtmlArgs({ refs: [3, '[4]', 3, 'x'] }, 12000)).toEqual({ refs: [3, 4], up: 0, depth: 2, maxChars: 12000, extraRefs: 0 });
    const many = getHtmlArgs({ refs: Array.from({ length: 40 }, (_, i) => i + 1), up: 9, depth: 50, max_chars: 99999 }, 4000);
    expect(many).toMatchObject({ up: 5, depth: 10, maxChars: 4000, extraRefs: 10 });
    expect(many.refs).toHaveLength(GET_HTML.refsMax);
    expect(getHtmlArgs({ refs: '7, 8', up: -2, depth: 0, max_chars: 10 }, 12000)).toMatchObject({ refs: [7, 8], up: 0, depth: 0, maxChars: GET_HTML.minChars });
    expect(getHtmlArgs({}, 12000).refs).toEqual([]);
  });
});

describe('shortening by structure', () => {
  it('keeps every tag and attribute name, and writes a void element without a closing tag', () => {
    const out = renderHtml(el('form', { action: '/login', method: 'post', novalidate: '' }, [el('input', { type: 'email', name: 'email' }), el('button', {}, [text('Log in')])]), { depth: 2 });
    expect(out.html).toBe('<form action="/login" method="post" novalidate>\n  <input type="email" name="email">\n  <button>Log in</button>\n</form>');
    expect(out.shortened).toBe(false);
  });

  it('keeps the start of a text node over 200 characters and says how much was left out', () => {
    const out = renderHtml(el('p', {}, [text('a'.repeat(250))]), { depth: 2 });
    expect(out.html).toBe(`<p>${'a'.repeat(200)}…(+50 chars)</p>`);
    expect(out.shortened).toBe(true);
  });

  it('counts what the page side already left out of a long text node', () => {
    const out = renderHtml(el('p', {}, [text('b'.repeat(300), 30000)]), { depth: 2 });
    expect(out.html).toContain('…(+29800 chars)');
  });

  it('keeps the start of an attribute value over 200 characters (data URLs, srcset, styles)', () => {
    const src = 'data:image/png;base64,' + 'A'.repeat(500);
    const out = renderHtml(el('img', { src, alt: 'logo' }), { depth: 2 });
    expect(out.html).toBe(`<img src="${src.slice(0, 200)}…(+322 chars)" alt="logo">`);
  });

  it('shows 3 of a run of same tag and class siblings, then one line with how many more', () => {
    const rows = Array.from({ length: 10 }, (_, i) => el('li', { class: 'row' }, [text(`Row ${i + 1}`)]));
    const out = renderHtml(el('ul', {}, [...rows, el('li', { class: 'last' }, [text('End')])]), { depth: 2 });
    expect(out.html).toBe('<ul>\n  <li class="row">Row 1</li>\n  <li class="row">Row 2</li>\n  <li class="row">Row 3</li>\n  <!-- 7 more <li class="row"> -->\n  <li class="last">End</li>\n</ul>');
    expect(out.shortened).toBe(true);
  });

  it('never folds form controls, so a hidden input among look-alike inputs stays in view', () => {
    const inputs = Array.from({ length: 6 }, (_, i) => el('input', { type: i === 5 ? 'hidden' : 'text', name: `f${i}` }));
    const out = renderHtml(el('form', {}, inputs), { depth: 1 });
    expect(out.html).not.toContain('more <input');
    expect(out.html).toContain('name="f5"');
  });

  it('leaves a run of exactly 3 alone', () => {
    const rows = Array.from({ length: 3 }, (_, i) => el('li', { class: 'row' }, [text(`Row ${i + 1}`)]));
    expect(renderHtml(el('ul', {}, rows), { depth: 2 }).html).not.toContain('more');
  });

  it('replaces children below the depth with a comment giving their count and size', () => {
    const deep = el('div', { id: 'a' }, [el('section', {}, [el('p', {}, [text('x')])], { inner: 1234 })]);
    expect(renderHtml(deep, { depth: 1 }).html).toBe('<div id="a">\n  <section><!-- 1 child, 1234 chars --></section>\n</div>');
    expect(renderHtml(deep, { depth: 0 }).html).toBe('<div id="a"><!-- 1 child, 10 chars --></div>');
  });

  it('says how many children the page side did not read', () => {
    const big = el('ul', {}, [el('li', {}, [text('one')])], { childCount: 41, notRead: 40 });
    expect(renderHtml(big, { depth: 2 }).html).toContain('<!-- 40 more children not read -->');
  });

  it('keeps the first 500 characters of an inline script or style', () => {
    const out = renderHtml(el('script', {}, [text('x'.repeat(800))]), { depth: 2 });
    expect(out.html).toBe(`<script>${'x'.repeat(500)}…(+300 chars)</script>`);
  });

  it('escapes text and quotes so the output stays HTML', () => {
    expect(renderHtml(el('p', { title: 'say "hi"' }, [text('a < b & c')]), { depth: 2 }).html).toBe('<p title="say &quot;hi&quot;">a &lt; b &amp; c</p>');
  });
});

describe('masking before shortening', () => {
  const form = el('form', {}, [
    el('input', { type: 'hidden', name: 'step', value: '2' }),
    el('input', { type: 'password', name: 'pw', value: 'hunter2' }),
    el('input', { type: 'text', name: 'api_key', value: 'k-123' }),
    el('div', { 'data-csrf': 'tok', 'data-row': '4' }),
    el('meta', { name: 'csrf-token', content: 'abc' }),
    el('meta', { name: 'viewport', content: 'width=device-width' }),
  ]);

  it('hides hidden and password values and credential-like attributes and meta contents', () => {
    const { node, masked } = maskHtmlTree(form, { reveal: false });
    const html = renderHtml(node, { depth: 2 }).html;
    expect(html).toContain('<input type="hidden" name="step" value="••••">');
    expect(html).toContain('<input type="password" name="pw" value="••••">');
    expect(html).toContain('<input type="text" name="api_key" value="••••">');
    expect(html).toContain('<div data-csrf="••••" data-row="4">');
    expect(html).toContain('<meta name="csrf-token" content="••••">');
    expect(html).toContain('<meta name="viewport" content="width=device-width">');
    expect(masked).toBe(true);
  });

  it('shows them on a site the user opened up, still with vault secrets masked', () => {
    const { node, masked } = maskHtmlTree(form, { reveal: true, mask: (s) => s.replaceAll('hunter2', '[secret]') });
    const html = renderHtml(node, { depth: 2 }).html;
    expect(html).toContain('value="[secret]"');
    expect(html).toContain('<input type="hidden" name="step" value="2">');
    expect(masked).toBe(false);
  });

  it('hides credential values written inside inline scripts, textareas and URLs, and known token shapes', () => {
    const page = el('div', { 'data-config': '{"apiKey":"cfg-999"}' }, [
      el('script', {}, [text('window.__BOOT={csrfToken:"abc123def", user:"ann", "session_id": "s-77"}; var x = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";')]),
      el('textarea', {}, [text('token=tx-555&lang=en')]),
      el('a', { href: '/reset?user=ann&token=link-tok-1&sig=zz9' }, [text('Reset')]),
      el('img', { src: 'https://cdn.test/a.png?X-Amz-Signature=deadbeef&w=2' }),
      el('form', { action: '/pay?sid=S1D' }),
      el('p', {}, [text('Keys like sk-abcdefghijklmnop1234 and AKIAABCDEFGHIJKLMNOP show as written in visible text')]),
    ]);
    const { node, masked } = maskHtmlTree(page, { reveal: false });
    const html = renderHtml(node, { depth: 3 }).html;
    for (const secret of ['abc123def', 's-77', 'eyJhbGci', 'tx-555', 'link-tok-1', 'zz9', 'deadbeef', 'S1D', 'cfg-999']) expect(html).not.toContain(secret);
    expect(html).toContain('user:"ann"');
    expect(html).toContain('lang=en');
    expect(html).toContain('user=ann');
    expect(html).toContain('w=2');
    expect(html).toContain('sk-abcdefghijklmnop1234');
    expect(masked).toBe(true);
    const shown = renderHtml(maskHtmlTree(page, { reveal: true }).node, { depth: 3 }).html;
    expect(shown).toContain('abc123def');
    expect(shown).toContain('link-tok-1');
  });

  it('masks a secret that straddles the 200-character cut before cutting', () => {
    const secret = 'S3CRET-VALUE-XYZ';
    const long = 'a'.repeat(195) + secret + 'b'.repeat(100);
    const { node } = maskHtmlTree(el('p', { title: long }, [text(long)]), { reveal: true, mask: (s) => s.replaceAll(secret, '••••') });
    const html = renderHtml(node, { depth: 2 }).html;
    expect(html).not.toContain('S3CRET');
    expect(html).not.toContain('S3C');
  });
});

describe('the budget', () => {
  it('shares the total out so one large element cannot starve the others, and passes what one leaves on', () => {
    const asked: number[] = [];
    const sizes = [100, 5000, 100];
    const parts = shareBudget(3000, sizes.map((n) => (budget: number) => {
      asked.push(budget);
      return 'x'.repeat(Math.min(n, budget));
    }));
    expect(asked).toEqual([1000, 1450, 1450]);
    expect(parts.map((p) => p.length)).toEqual([100, 1450, 100]);
  });

  it('shortens a large element by showing fewer levels, never by cutting it at a character', () => {
    const items = Array.from({ length: 30 }, (_, i) => el('div', { class: `c${i}` }, [el('p', {}, [text('word '.repeat(30))])]));
    const tree = el('main', {}, items, { inner: 99999 });
    const fit = fitHtml(tree, 2, 1500);
    expect(fit.html.length).toBeLessThanOrEqual(1500);
    expect(fit.depthShown).toBeLessThan(2);
    expect(fit.html.endsWith('</main>')).toBe(true);
    expect(fit.shortened).toBe(true);
  });
});

describe('the get_html tool', () => {
  function htmlBrowser(items: HtmlItem[]) {
    const calls: unknown[][] = [];
    const b = {
      tabId: 5,
      tab: async () => ({ id: 5, url: 'https://shop.test/' }),
      collectHtml: async (...args: unknown[]) => {
        calls.push(args);
        return items;
      },
    } as unknown as BrowserController;
    return { b, calls };
  }
  const input = el('input', { type: 'hidden', name: 'csrf_token', value: 'abc' });

  it('returns the elements it found, names the refs that are gone, and shows a shared element once', async () => {
    const { b, calls } = htmlBrowser([
      { ref: 4, status: 'ok', tag: 'input', outer: 60, up: 0, docUrl: 'https://shop.test/', node: input },
      { ref: 9, status: 'missing' },
      { ref: 5, status: 'same', as: 4 },
    ]);
    const out = await executeTool('get_html', { refs: [4, 9, 5], depth: 3 }, { browser: b, folders: [], vision: false, pageDetail: 'compact' });
    expect(out.error).toBeFalsy();
    expect(calls[0]).toEqual([[4, 9, 5], 0, 3]);
    expect(out.text).toContain('[4] <input>');
    expect(out.text).toContain('value="••••"');
    expect(out.text).toContain('[9]');
    expect(out.text).toMatch(/Not on the page any more[^\n]*\[9\]/);
    expect(out.text).toMatch(/Same element as \[4\][^\n]*\[5\]/);
    expect(out.text).toContain('up to 4000 chars');
    expect(out.text).toMatch(/Settings/);
  });

  it('shows credential values on a site the user opened up', async () => {
    const { b } = htmlBrowser([{ ref: 4, status: 'ok', tag: 'input', outer: 60, up: 0, docUrl: 'https://shop.test/', node: input }]);
    const out = await executeTool('get_html', { refs: [4] }, { browser: b, folders: [], vision: false, rawRequestSites: ['shop.test'] });
    expect(out.text).toContain('value="abc"');
  });

  it('says when an element was shortened and how long it was, so it can be asked for again', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => el('li', { class: `r${i}` }, [text('item '.repeat(40))]));
    const { b } = htmlBrowser([{ ref: 2, status: 'ok', tag: 'ul', outer: 12345, up: 1, docUrl: 'https://shop.test/', node: el('ul', {}, rows, { inner: 12300 }) }]);
    const out = await executeTool('get_html', { refs: [2], up: 1 }, { browser: b, folders: [], vision: false, pageDetail: 'compact' });
    expect(out.text).toMatch(/\[2\] up 1 → <ul> — 12345 chars, shortened/);
    expect(out.text.length).toBeLessThan(4600);
  });

  it('keeps the whole answer inside the budget: an element with no room left is named, not shown', async () => {
    const attrs = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`data-a${i}`, 'v'.repeat(60)]));
    const items: HtmlItem[] = Array.from({ length: 30 }, (_, i) => ({ ref: i + 1, status: 'ok', tag: 'div', outer: 2000, up: 0, docUrl: 'https://shop.test/', node: el('div', attrs, [text('hello')]) }));
    const { b } = htmlBrowser(items);
    const out = await executeTool('get_html', { refs: items.map((i) => i.ref) }, { browser: b, folders: [], vision: false, pageDetail: 'compact' });
    const notes = out.text.split('\n').filter((l) => /^Not shown/.test(l)).join('\n');
    expect(out.text.length - notes.length).toBeLessThanOrEqual(4000 + 200);
    expect(out.text).toMatch(/\[\d+\] <div> — 2000 chars, not shown: no room left/);
  });

  it('fails with an actionable message when no ref was given or none is left', async () => {
    const { b } = htmlBrowser([{ ref: 1, status: 'missing' }]);
    const none = await executeTool('get_html', {}, { browser: b, folders: [], vision: false });
    expect(none.error).toBe(true);
    expect(none.text).toMatch(/refs/);
    const gone = await executeTool('get_html', { refs: [1] }, { browser: b, folders: [], vision: false });
    expect(gone.error).toBe(true);
    expect(gone.text).toMatch(/get_page|find/);
  });

  it('is a read-only tool everyone gets, labelled in both languages', () => {
    expect(READ_ONLY.has('get_html')).toBe(true);
    expect(getToolDefs({ folders: [], vision: false, readOnly: true }).map((d) => d.name)).toContain('get_html');
    expect(describeCall('get_html', { refs: [3, 4] })).toMatch(/HTML.*3, 4/);
  });
});
