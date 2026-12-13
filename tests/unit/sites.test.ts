import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { makeSitePolicy, parseSitePatterns, siteRefusal } from '../../src/lib/agent/sites';

// The tools only reach chrome.* for the debugger, the network log and going forward.
const forward: number[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    goForward: async (id: number) => {
      forward.push(id);
    },
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
const { buildSystemPrompt } = await import('../../src/lib/agent/agent');
const { normalizeSettings, sitePolicy, webToolOptions } = await import('../../src/lib/settings-store');

setLang('en');

const POLICY = makeSitePolicy('example.com\n*.example.com\nexample.org  # payments', 'admin-*.example.com\npartner.example.com')!;

describe('site patterns', () => {
  it('matches hosts, subdomains and * groups, with exclusions first', () => {
    expect(siteRefusal('https://example.com/', POLICY)).toBeUndefined();
    expect(siteRefusal('https://shop.example.com/x?y=1', POLICY)).toBeUndefined();
    expect(siteRefusal('https://a.b.example.com/', POLICY)).toBeUndefined();
    expect(siteRefusal('example.org/docs', POLICY)).toBeUndefined();
    expect(siteRefusal('https://www.example.org/', POLICY)).toMatch(/not one of the allowed/);
    expect(siteRefusal('https://admin-panel.example.com/', POLICY)).toMatch(/excluded \(admin-\*\.example\.com\)/);
    expect(siteRefusal('https://partner.example.com/', POLICY)).toMatch(/excluded/);
    expect(siteRefusal('https://evil-example.com/', POLICY)).toMatch(/not one of the allowed/);
    expect(siteRefusal('https://example.com.evil.net/', POLICY)).toMatch(/not one of the allowed/);
    expect(siteRefusal('https://EXAMPLE.COM./', POLICY)).toBeUndefined();
  });

  it('allows only the default port unless a pattern names one', () => {
    expect(siteRefusal('https://api.example.com:9443/api/', POLICY)).toMatch(/api\.example\.com:9443 is not one/);
    expect(siteRefusal('https://example.com:443/', POLICY)).toBeUndefined(); // the default port is no port
    expect(siteRefusal('http://example.com:443/', POLICY)).toMatch(/not one of the allowed/);
    const withPort = makeSitePolicy('localhost:5173', '')!;
    expect(siteRefusal('http://localhost:5173/app', withPort)).toBeUndefined();
    expect(siteRefusal('http://localhost/', withPort)).toMatch(/not one/);
  });

  it('refuses non-web schemes and bad addresses', () => {
    expect(siteRefusal('file:///etc/passwd', POLICY)).toMatch(/file: pages/);
    expect(siteRefusal('javascript:alert(1)', POLICY)).toMatch(/javascript: pages/);
    expect(siteRefusal('chrome://settings', POLICY)).toMatch(/chrome: pages/);
    expect(siteRefusal('https://', POLICY)).toMatch(/not a valid address/);
  });

  it('reads pasted URLs, commas and comments; nothing listed = no policy', () => {
    expect(parseSitePatterns('https://www.example.net/path?q=1, # note\n\n*.example.com:8443').map((p) => [p.text, p.port])).toEqual([
      ['https://www.example.net/path?q=1', undefined],
      ['*.example.com:8443', '8443'],
    ]);
    expect(siteRefusal('https://www.example.net/', makeSitePolicy('https://www.example.net/path', '')!)).toBeUndefined();
    expect(makeSitePolicy(' \n# only a comment', '')).toBeUndefined();
    // Exclusions alone: every other site is allowed.
    const blockOnly = makeSitePolicy('', 'admin-*.example.com')!;
    expect(siteRefusal('https://example.com/', blockOnly)).toBeUndefined();
    expect(siteRefusal('https://admin-panel.example.com/', blockOnly)).toMatch(/excluded/);
  });
});

describe('settings', () => {
  it('applies the lists only when switched on, and then turns web search off', () => {
    const lists = { allow: 'example.com', block: '' };
    expect(sitePolicy(normalizeSettings({ siteLimit: { ...lists, enabled: false } }))).toBeUndefined();
    const on = normalizeSettings({ siteLimit: { ...lists, enabled: true }, linkCheck: false });
    expect(sitePolicy(on)).toBeDefined();
    expect(webToolOptions(on)).toBeUndefined();
    expect(webToolOptions(normalizeSettings({ siteLimit: { ...lists, enabled: false } }))).toBeDefined();
    expect(on.toolGroups?.qa).toBe(false);
    // A wrongly typed value is dropped rather than breaking the panel.
    expect(normalizeSettings({ siteLimit: { enabled: 'yes', allow: 3 } }).siteLimit).toEqual({});
  });
});

/** A tab that "navigates" by changing its URL, with a link and a submit button on the page. */
function fakeBrowser(start: string, opts: { redirectTo?: string } = {}) {
  const calls: string[] = [];
  const history = [start];
  let url = start;
  const b = {
    tabId: 7,
    lastTarget: undefined,
    tab: async () => ({ id: 7, url }),
    snapshotText: async () => `<page_snapshot>${url}</page_snapshot>`,
    screenshot: async () => '',
    settle: async () => {},
    describe: async () => ({ role: 'link', name: 'Go', tag: 'a' }),
    submitLabel: async () => '',
    navTarget: async (ref: number) => (ref === 1 ? 'https://admin-panel.example.com/x' : ref === 2 ? 'https://shop.example.com/next' : 'javascript:void(0)'),
    navigate: async (to: string) => {
      calls.push(`navigate ${to}`);
      url = opts.redirectTo ?? to;
      history.push(url);
      return `Navigated to ${to}`;
    },
    click: async (ref: number) => {
      calls.push(`click ${ref}`);
      if (ref === 2) {
        url = opts.redirectTo ?? 'https://shop.example.com/next';
        history.push(url);
      }
      return `Clicked [${ref}]`;
    },
    back: async () => {
      calls.push('back');
      history.pop();
      url = history[history.length - 1] ?? 'about:blank';
      return 'Went back';
    },
    links: async () => ({
      origin: 'https://example.com',
      links: [
        { href: 'https://example.com/a', text: 'a' },
        { href: 'https://admin-panel.example.com/b', text: 'b' },
      ],
    }),
  };
  return { b, calls, url: () => url };
}

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, sites: POLICY, ...extra });

describe('tools under a site limit', () => {
  beforeEach(() => {
    forward.length = 0;
  });

  it('leaves web_search and (when switched off) check_links out, and tells the model the sites', () => {
    const web = { engine: 'auto', region: 'auto', results: 5, useTabs: true, blocked: [], allowHosts: [] } as never;
    const names = (x: object) => getToolDefs({ folders: [], vision: false, ...x }).map((d) => d.name);
    expect(names({ web })).toContain('web_search');
    expect(names({ web, sites: POLICY })).not.toContain('web_search');
    expect(names({})).not.toContain('check_links');
    expect(names({ toolGroups: { qa: true } })).toContain('check_links');
    expect(names({ linkCheck: false })).not.toContain('check_links');
    const prompt = buildSystemPrompt({ folders: [], vision: false, web, sites: POLICY });
    expect(prompt).toContain('allowed: example.com, *.example.com, example.org; excluded: admin-*.example.com, partner.example.com');
    expect(prompt).not.toContain('web_search looks things up');
  });

  it('refuses navigate and open_tab to other sites before anything is sent', async () => {
    const { b, calls } = fakeBrowser('https://example.com/');
    const r = await executeTool('navigate', { url: 'https://api.example.com:9443/api/x' }, ctxFor(b));
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^Not opened: api\.example\.com:9443 is not one of the allowed sites/);
    expect(calls).toEqual([]);
    const tabs = { list: async () => [], open: vi.fn() };
    const o = await executeTool('open_tab', { url: 'https://admin-panel.example.com/' }, ctxFor(b, { tabs }));
    expect(o.text).toMatch(/^Not opened: admin-panel\.example\.com is excluded/);
    expect(tabs.open).not.toHaveBeenCalled();
    const ok = await executeTool('navigate', { url: 'shop.example.com/checkout' }, ctxFor(b));
    expect(ok.error).toBeUndefined();
    expect(calls).toEqual(['navigate shop.example.com/checkout']);
  });

  it('refuses a click on a link that leads elsewhere, but not script links', async () => {
    const { b, calls } = fakeBrowser('https://example.com/');
    const r = await executeTool('click', { ref: 1 }, ctxFor(b));
    expect(r.text).toMatch(/^Not clicked: \[1\] leads to https:\/\/admin-panel\.example\.com\/x/);
    expect(calls).toEqual([]);
    expect((await executeTool('click', { ref: 3 }, ctxFor(b))).error).toBeUndefined();
    expect(calls).toEqual(['click 3']);
  });

  it('on a page outside the limit only reading and navigate are allowed', async () => {
    const { b, calls } = fakeBrowser('https://www.google.com/');
    const r = await executeTool('scroll', { direction: 'down' }, ctxFor(b));
    expect(r.text).toMatch(/"scroll" is not allowed on this page: www\.google\.com is not one/);
    expect((await executeTool('get_page', {}, ctxFor(b))).error).toBeUndefined();
    expect((await executeTool('navigate', { url: 'https://example.com/' }, ctxFor(b))).error).toBeUndefined();
    expect(calls).toEqual(['navigate https://example.com/']);
  });

  it('stops the run and goes back when a redirect leaves the sites', async () => {
    const { b, calls, url } = fakeBrowser('https://example.com/', { redirectTo: 'https://evil.example/landing' });
    const r = await executeTool('click', { ref: 2 }, ctxFor(b));
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: the page went to https:\/\/evil\.example\/landing, outside the allowed sites \(evil\.example is not one of the allowed sites\) and went back/);
    expect(calls).toEqual(['click 2', 'back']);
    expect(url()).toBe('https://example.com/');
  });

  it('undoes a go_back that left the sites by going forward', async () => {
    const { b } = fakeBrowser('https://www.google.com/');
    await b.navigate('https://example.com/');
    const r = await executeTool('go_back', {}, ctxFor(b));
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/went forward again/);
    expect(forward).toEqual([7]);
  });

  it('refuses check_links when off and web_search under the limit; link check skips links outside it', async () => {
    const { b } = fakeBrowser('https://example.com/');
    expect((await executeTool('check_links', {}, ctxFor(b, { linkCheck: false }))).text).toMatch(/check_links is turned off/);
    expect((await executeTool('web_search', { query: 'x' }, ctxFor(b))).text).toMatch(/Web search is off while the site limit is on/);
    const fetched: [string, string][] = [];
    vi.stubGlobal('fetch', async (u: string, init: { redirect: string }) => {
      fetched.push([u, init.redirect]);
      return { status: 0, ok: false, type: 'opaqueredirect', url: u, body: null };
    });
    const r = await executeTool('check_links', { same_origin: false }, ctxFor(b, { toolGroups: { qa: true } }));
    // Only the allowed link; its redirect, whose target Chrome did not report here, is not followed.
    expect(fetched).toEqual([['https://example.com/a', 'manual']]);
    expect(r.text).toMatch(/1 links outside the allowed sites skipped; 1 not checked: .*\): 0 broken/);
    expect(r.table?.rows[0][0]).toMatch(/^not checked: it redirects elsewhere, and where to could not be checked/);
    vi.unstubAllGlobals();
  });
});
