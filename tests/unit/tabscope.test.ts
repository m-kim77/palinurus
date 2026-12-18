import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

// A few fake tabs; the scope and the tab tools only reach for chrome.tabs.
const open = new Map<number, { id: number; title: string; url: string; windowId: number; index: number; autoDiscardable?: boolean; status?: string }>();
const updates: [number, object][] = [];
const creates: Array<{ url?: string; active?: boolean; windowId?: number; index?: number }> = [];
let nextId = 50;
type NewTab = { id?: number; openerTabId?: number; url?: string; pendingUrl?: string; active?: boolean; windowId?: number };
const onCreated: ((tab: NewTab) => void)[] = [];
const onActivated: ((info: { tabId: number; windowId: number }) => void)[] = [];
const onDebuggerEvent: ((source: { tabId?: number }, method: string, params: object) => void)[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: (f: (typeof onDebuggerEvent)[number]) => onDebuggerEvent.push(f) }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}) },
  tabs: {
    onCreated: { addListener: (f: (typeof onCreated)[number]) => onCreated.push(f) },
    onActivated: { addListener: (f: (typeof onActivated)[number]) => onActivated.push(f) },
    query: async () => [{ id: 1, windowId: 1, active: true }],
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => {
      const t = open.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      return { status: 'complete', ...t };
    },
    create: async (p: { url: string; active?: boolean; windowId?: number; index?: number }) => {
      creates.push({ ...p });
      const id = nextId++;
      open.set(id, { id, title: '', url: p.url, windowId: p.windowId ?? 1, index: p.index ?? 0 });
      return open.get(id);
    },
    update: async (id: number, p: { url?: string; autoDiscardable?: boolean }) => {
      updates.push([id, p]);
      const t = open.get(id)!;
      if (p.url) Object.assign(t, { url: p.url, title: 'Opened', status: 'complete' });
      return t;
    },
    remove: async (id: number) => {
      open.delete(id);
    },
  },
  scripting: { executeScript: vi.fn(async () => [{ result: undefined }]) },
});
const { BrowserController } = await import('../../src/lib/browser/actions');
const { TabScope, aliasFor } = await import('../../src/lib/browser/tabscope');
const { MAX_AGENT_TABS } = await import('../../src/lib/browser/agent-tabs');
const { ActivityReporter, activityEntries } = await import('../../src/lib/activity/activity');
const { DEFAULT_BRAND } = await import('../../src/lib/activity/brand');
const { makeSitePolicy } = await import('../../src/lib/agent/sites');
const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
const { buildSystemPrompt } = await import('../../src/lib/agent/agent');
const { stepToCode } = await import('../../src/lib/agent/steps');

setLang('en');

beforeEach(() => {
  open.clear();
  updates.length = 0;
  creates.length = 0;
  open.set(1, { id: 1, title: 'Mail', url: 'chrome://newtab/', windowId: 1, index: 0 });
  open.set(2, { id: 2, title: 'Docs', url: 'chrome://version/', windowId: 1, index: 1 });
  open.set(3, { id: 3, title: 'Bank', url: 'chrome://settings/', windowId: 1, index: 2 });
});

describe('TabScope', () => {
  it('two opens that start together cannot exceed the agent-tab limit by one', async () => {
    const scope = new TabScope([1], 1, new Map(), { maxAgentTabs: 2 });
    await scope.open('https://example.com/a');
    const results = await Promise.allSettled([scope.open('https://example.com/b'), scope.open('https://example.com/c')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/Agent tab limit reached/);
    expect(creates).toHaveLength(2);
  });

  it('a failed create gives its place back to the next open', async () => {
    const scope = new TabScope([1], 1, new Map(), { maxAgentTabs: 1 });
    const create = chrome.tabs.create;
    chrome.tabs.create = (async () => {
      throw new Error('boom');
    }) as never;
    await expect(scope.open('https://example.com/a')).rejects.toThrow('boom');
    chrome.tabs.create = create;
    await expect(scope.open('https://example.com/b')).resolves.toBeTypeOf('number');
  });

  it('names tabs T1, T2… once per chat and resolves what the model writes', () => {
    const aliases = new Map<number, number>();
    const scope = new TabScope([1, 2], 1, aliases);
    expect(scope.alias(1)).toBe('T1');
    expect(scope.alias(2)).toBe('T2');
    expect(scope.resolve('T2')).toBe(2);
    expect(scope.resolve('t1')).toBe(1);
    expect(scope.resolve(2)).toBe(2);
    expect(scope.resolve('T3')).toBeUndefined();
    // A tab that left and a new one: numbers are not reused.
    scope.remove(1);
    scope.add(3);
    expect(scope.alias(3)).toBe('T3');
    expect(scope.resolve('T1')).toBeUndefined();
    // The next request of the chat keeps the names.
    expect(new TabScope([2, 3], 2, aliases).alias(2)).toBe('T2');
    expect(aliasFor(aliases, 1)).toBe('T1');
  });

  it('keeps a replaced tab in its place with its name, and drops closed tabs from the list', async () => {
    const changes: number[][] = [];
    const scope = new TabScope([1, 2], 2, new Map(), { onChange: (ids) => changes.push(ids) });
    open.set(9, { ...open.get(2)!, id: 9 });
    open.delete(2);
    scope.replace(2, 9);
    expect(scope.all()).toEqual([1, 9]);
    expect(scope.current).toBe(9);
    expect(scope.alias(9)).toBe('T2');
    expect(scope.browser().tabId).toBe(9);
    open.delete(1);
    expect((await scope.list()).map((t) => t.alias)).toEqual(['T2']);
    expect(changes.at(-1)).toEqual([9]);
  });

  it('keeps tabs from being discarded during a run and gives that back afterwards', async () => {
    const scope = new TabScope([1], 1, new Map());
    await scope.begin();
    expect(updates).toContainEqual([1, { autoDiscardable: false }]);
    scope.end();
    expect(updates).toContainEqual([1, { autoDiscardable: true }]);
  });

  it('shares the discard guard between scopes and moves it to the new id when Chrome replaces a tab', async () => {
    const a = new TabScope([2], 2, new Map());
    const b = new TabScope([2], 2, new Map());
    await a.begin();
    await b.begin();
    a.end();
    // b still uses the tab: a's cleanup must not unguard it.
    expect(updates).not.toContainEqual([2, { autoDiscardable: true }]);
    open.set(9, { ...open.get(2)!, id: 9, autoDiscardable: true });
    open.delete(2);
    b.replace(2, 9);
    await new Promise((r) => setTimeout(r, 0));
    expect(updates).toContainEqual([9, { autoDiscardable: false }]);
    b.end();
    expect(updates).toContainEqual([9, { autoDiscardable: true }]);
  });

  it('keeps a tab the page opens during a run in the background and adds it to the scope', async () => {
    const changes: number[][] = [];
    // T2 is in the background; the user looks at tab 1.
    const scope = new TabScope([1, 2], 2, new Map(), { onChange: (ids) => changes.push(ids) });
    expect(scope.browser().keepNewTabs).toBe(false);
    await scope.begin();
    await new Promise((r) => setTimeout(r, 0));
    // The debugger says T2 opens it; Chrome names the active tab 1 as the opener and fronts the new tab.
    for (const f of onDebuggerEvent) f({ tabId: 2 }, 'Page.windowOpen', { url: 'https://example.com/popup' });
    open.set(60, { id: 60, title: '', url: 'https://example.com/popup', windowId: 1, index: 3 });
    for (const f of onCreated) f({ id: 60, openerTabId: 1, pendingUrl: 'https://example.com/popup', active: true, windowId: 1 });
    expect(scope.all()).toEqual([1, 2, 60]);
    expect(scope.current).toBe(2);
    expect(changes.at(-1)).toEqual([1, 2, 60]);
    // The tab the user was looking at comes back to the front (after its own switch was noted); nothing is loaded into the opener.
    await new Promise((r) => setTimeout(r, 0));
    expect(updates).toContainEqual([1, { active: true }]);
    expect(updates.some(([, p]) => 'url' in p)).toBe(false);
    expect(await scope.takeOpened({ rawSites: [] })).toEqual(['T3 — https://example.com/popup']);
    expect(await scope.takeOpened({ rawSites: [] })).toEqual([]);
    scope.end();
    // After the run, tabs the page opens are the user's own.
    for (const f of onDebuggerEvent) f({ tabId: 2 }, 'Page.windowOpen', { url: 'https://example.com/later' });
    open.set(61, { id: 61, title: '', url: 'https://example.com/later', windowId: 1, index: 4 });
    for (const f of onCreated) f({ id: 61, openerTabId: 2, pendingUrl: 'https://example.com/later', windowId: 1 });
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(61)).toBe(false);
  });

  it('masks the address of a tab the page opened before naming it to the model', async () => {
    const scope = new TabScope([1, 2], 2, new Map());
    await scope.begin();
    await new Promise((r) => setTimeout(r, 0));
    const url = 'https://example.com/popup?token=OPENEDcanary7d1f9e&page=2';
    for (const f of onDebuggerEvent) f({ tabId: 2 }, 'Page.windowOpen', { url });
    open.set(62, { id: 62, title: '', url, windowId: 1, index: 3 });
    for (const f of onCreated) f({ id: 62, openerTabId: 2, pendingUrl: url, windowId: 1 });
    const lines = await scope.takeOpened({ rawSites: [] });
    expect(lines.join(' ')).not.toContain('OPENEDcanary');
    expect(lines.join(' ')).toContain('page=2');
    scope.end();
  });

  it('falls back to the opener Chrome names when no debugger event matched the new tab', async () => {
    const scope = new TabScope([1], 1, new Map());
    await scope.begin();
    open.set(62, { id: 62, title: '', url: 'https://example.com/x', windowId: 1, index: 3 });
    for (const f of onCreated) f({ id: 62, openerTabId: 1, url: 'https://example.com/x', windowId: 1 });
    expect(scope.has(62)).toBe(false);
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(62)).toBe(true);
    // A tab with no opener (Ctrl+T) stays the user's.
    open.set(63, { id: 63, title: '', url: 'chrome://newtab/', windowId: 1, index: 4 });
    for (const f of onCreated) f({ id: 63, url: 'chrome://newtab/', windowId: 1 });
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(63)).toBe(false);
    scope.end();
  });

  it('an MCP lane adopts a tab whose address differs only when Chrome names one of its tabs as the opener', async () => {
    // Tab 2 is the lane's; tab 3 is not watched (another session's, or the user's).
    const scope = new TabScope([2], 2, new Map(), { ownOpenerOnly: true });
    await scope.begin();
    await new Promise((r) => setTimeout(r, 0));
    // Tab 2 asks to open a page; a tab with another address comes, opened by tab 3: not the lane's.
    for (const f of onDebuggerEvent) f({ tabId: 2 }, 'Page.windowOpen', { url: 'https://example.com/asked' });
    open.set(64, { id: 64, title: '', url: 'https://example.com/other', windowId: 1, index: 3 });
    for (const f of onCreated) f({ id: 64, openerTabId: 3, url: 'https://example.com/other', windowId: 1 });
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(64)).toBe(false);
    // A redirected tab Chrome says tab 2 opened is the lane's.
    open.set(65, { id: 65, title: '', url: 'https://example.com/redirected', windowId: 1, index: 4 });
    for (const f of onCreated) f({ id: 65, openerTabId: 2, url: 'https://example.com/redirected', windowId: 1 });
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(65)).toBe(true);
    // A blank tab with no opener (one the extension made for another session) is never paired, not even with window.open('').
    for (const f of onDebuggerEvent) f({ tabId: 2 }, 'Page.windowOpen', { url: '' });
    open.set(66, { id: 66, title: '', url: 'about:blank', windowId: 1, index: 5 });
    for (const f of onCreated) f({ id: 66, url: 'about:blank', windowId: 1 });
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(66)).toBe(false);
    scope.end();
  });

  it('a chat scope still takes a redirected tab by elimination, as before', async () => {
    const scope = new TabScope([2], 2, new Map());
    await scope.begin();
    await new Promise((r) => setTimeout(r, 0));
    for (const f of onDebuggerEvent) f({ tabId: 2 }, 'Page.windowOpen', { url: 'https://example.com/asked2' });
    open.set(67, { id: 67, title: '', url: 'https://example.com/landed', windowId: 1, index: 6 });
    for (const f of onCreated) f({ id: 67, openerTabId: 1, url: 'https://example.com/landed', windowId: 1 });
    await new Promise((r) => setTimeout(r, 450));
    expect(scope.has(67)).toBe(true);
    scope.end();
  });
});

describe('tab tools', () => {
  const ctxFor = (scope: InstanceType<typeof TabScope>) => ({ browser: scope.browser(), tabs: scope, folders: [], vision: false });

  it('are offered and explained only when the chat has a tab scope', () => {
    const scope = new TabScope([1], 1, new Map());
    const names = (c: object) => getToolDefs({ vision: false, ...c }).map((t) => t.name);
    expect(names({})).not.toContain('switch_tab');
    expect(names({ tabs: scope })).toEqual(expect.arrayContaining(['list_tabs', 'switch_tab', 'open_tab']));
    expect(buildSystemPrompt({ vision: false })).not.toContain('switch_tab');
    expect(buildSystemPrompt({ vision: false, tabs: scope })).toContain('You work only in the tabs the user gave you');
  });

  it('list_tabs shows only the scope; switch_tab refuses any other tab', async () => {
    const scope = new TabScope([1, 2], 1, new Map());
    const ctx = ctxFor(scope);
    const list = await executeTool('list_tabs', {}, ctx);
    expect(list.text).toContain('T1 "Mail"');
    expect(list.text).toContain('T2 "Docs"');
    expect(list.text).not.toContain('Bank');

    const denied = await executeTool('switch_tab', { tab: 'T3' }, ctx);
    expect(denied.error).toBe(true);
    expect(denied.text).toContain('not one of your tabs');
    expect(denied.text).toContain('T1, T2');
    expect(ctx.browser.tabId).toBe(1);

    const ok = await executeTool('switch_tab', { tab: 'T2' }, ctx);
    expect(ok.error).toBeUndefined();
    expect(ok.text).toContain('Now working in T2');
    // The tab's address goes with the step, so a replay can open that tab if it has no page for it yet.
    expect(ok.step).toEqual({ action: 'tab', value: 'T2', url: 'chrome://version/' });
    expect(ctx.browser.tabId).toBe(2);
    expect(scope.current).toBe(2);
  });

  it('open_tab opens a background tab next to the current one that joins the scope', async () => {
    const scope = new TabScope([1], 1, new Map());
    const ctx = ctxFor(scope);
    const out = await executeTool('open_tab', { url: 'https://chromewebstore.google.com/' }, ctx);
    const id = scope.current;
    expect(id).not.toBe(1);
    expect(scope.all()).toEqual([1, id]);
    expect(open.get(id)).toMatchObject({ windowId: 1, index: 1, url: 'https://chromewebstore.google.com/' });
    expect(ctx.browser.tabId).toBe(id);
    expect(out.text).toContain('Opened T2');
    expect(out.step).toMatchObject({ action: 'tab', value: 'T2', opened: true });
    expect(creates[0]).toMatchObject({ active: false });
    // Only web pages: a local file or a browser page is refused before any tab is made.
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)']) {
      const refused = await executeTool('open_tab', { url }, ctx);
      expect(refused.error).toBe(true);
      expect(refused.text).toContain('Only http and https');
    }
    expect(scope.all()).toEqual([1, id]);
  });

  it('switch_tab does not bring the tab to the front', async () => {
    const used: number[] = [];
    const scope = new TabScope([1, 2], 1, new Map(), { onTabUsed: (id) => used.push(id) });
    const ctx = ctxFor(scope);
    const out = await executeTool('switch_tab', { tab: 'T2' }, ctx);
    expect(out.error).toBeUndefined();
    expect(updates.some(([, p]) => 'active' in p)).toBe(false);
    expect(used).toContain(2);
  });

  it('limits concurrent agent-opened (closable) tabs to MAX_AGENT_TABS (6) and frees slots when closed', async () => {
    const navSpy = vi.spyOn(BrowserController.prototype, 'navigate').mockImplementation(async function (this: InstanceType<typeof BrowserController>, url: string) {
      await chrome.tabs.update(this.tabId, { url });
      return url;
    });
    try {
      // 3 user-picked tabs in scope do NOT count toward the 6 agent-opened tab limit.
      const closable = new Set<number>();
      const opened: number[] = [];
      const closed: number[] = [];
      const scope = new TabScope([1, 2, 3], 1, new Map(), {
        closable,
        onAgentTabOpened: (id) => opened.push(id),
        onAgentTabClosed: (id) => closed.push(id),
      });
      const ctx = ctxFor(scope);

      // Open MAX_AGENT_TABS (6) tabs with active: false
      for (let i = 0; i < MAX_AGENT_TABS; i++) {
        const out = await executeTool('open_tab', { url: `https://chromewebstore.google.com/p${i}` }, ctx);
        expect(out.error).toBeUndefined();
      }
      expect(opened).toHaveLength(MAX_AGENT_TABS);
      expect(creates).toHaveLength(MAX_AGENT_TABS);
      expect(creates.every((c) => c.active === false)).toBe(true);

      // 7th open_tab is refused before creating a new Chrome tab
      const over = await executeTool('open_tab', { url: 'https://chromewebstore.google.com/over' }, ctx);
      expect(over.error).toBe(true);
      expect(over.text).toMatch(/close.*tab.*try again/i);
      expect(creates).toHaveLength(MAX_AGENT_TABS);

      // Closing one agent tab frees a slot
      const toClose = opened[0];
      await scope.close(toClose);
      expect(closed).toEqual([toClose]);

      const afterClose = await executeTool('open_tab', { url: 'https://chromewebstore.google.com/retry' }, ctx);
      expect(afterClose.error).toBeUndefined();
      expect(creates).toHaveLength(MAX_AGENT_TABS + 1);

      // An agent tab closed externally by the user also frees a slot
      open.delete(opened[1]);
      const afterExternalClose = await executeTool('open_tab', { url: 'https://chromewebstore.google.com/after-ext' }, ctx);
      expect(afterExternalClose.error).toBeUndefined();
    } finally {
      navSpy.mockRestore();
    }
  });

  it('refuses close_tab on the last remaining tab in scope even if it is closable (last-tab exception)', async () => {
    const closable = new Set<number>([1]);
    const scope = new TabScope([1], 1, new Map(), { closable });
    const ctx = ctxFor(scope);
    expect(scope.canClose(1)).toBe(false);
    const out = await executeTool('close_tab', { tab: 'T1' }, ctx);
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/last remaining tab/i);
    expect(scope.all()).toEqual([1]);
    expect(open.has(1)).toBe(true);
  });
});

describe('tab steps in the Playwright export', () => {
  it('opens a new page for open_tab and goes back to the page of the tab for switch_tab', () => {
    expect(stepToCode({ action: 'tab', value: 'T2', url: 'https://example.com/', opened: true })).toBe('page = await page.context().newPage();\ntabs["T2"] = page;\nawait page.goto("https://example.com/");');
    expect(stepToCode({ action: 'tab', value: 'T1' })).toBe('if (!tabs["T1"]) {\n  tabs["T1"] = await page.context().newPage();\n}\npage = tabs["T1"];');
    expect(stepToCode({ action: 'tab', value: 'T1' })).not.toContain('TODO');
  });
});

describe('activity indicators across tab tools', () => {
  it('moves activity on open_tab, switch_tab, and close_tab, and leaves it unchanged on refusals', async () => {
    open.set(1, { id: 1, title: 'One', url: 'https://example.com/1', windowId: 1, index: 0 });
    open.set(2, { id: 2, title: 'Two', url: 'https://example.com/2', windowId: 1, index: 1 });
    const scriptCalls: { tabId: number; fn: string }[] = [];
    const execSpy = vi.mocked(chrome.scripting.executeScript).mockImplementation(async ({ target, func }: any) => {
      scriptCalls.push({ tabId: target.tabId, fn: func.name });
      if (func.name === 'paintOverlay') return [{ result: true }] as any;
      if (func.name === 'domSnapshot') {
        const t = open.get(target.tabId);
        return [{ result: { url: t?.url ?? '', title: t?.title ?? '', scrollY: 0, scrollHeight: 500, viewportHeight: 500, viewportWidth: 800, elements: [], omitted: 0, text: t?.title ?? '', textTruncated: false } }] as any;
      }
      return [{ result: undefined }] as any;
    });

    const aliases = new Map<number, number>();
    const closable = new Set<number>();
    const scope = new TabScope([1, 2], 1, aliases, { closable });
    const activity = new ActivityReporter('mcp', 'Claude Code', DEFAULT_BRAND);
    const ctx = { browser: scope.browser(), tabs: scope, folders: [], vision: false, activity };
    try {
      // open_tab moves activity from tab 1 to the newly opened tab.
      await executeTool('open_tab', { url: 'https://example.com/3' }, ctx);
      const openedId = scope.current;
      expect(openedId).not.toBe(1);
      expect(activityEntries()).toMatchObject([{ tabId: openedId, tool: 'open_tab' }]);
      expect(scriptCalls.filter((c) => c.tabId === 1).map((c) => c.fn)).toContain('clearOverlay');
      expect(scriptCalls.filter((c) => c.tabId === openedId).map((c) => c.fn)).toContain('paintOverlay');

      // switch_tab back to T1 moves activity to tab 1.
      scriptCalls.length = 0;
      await executeTool('switch_tab', { tab: 'T1' }, ctx);
      expect(activityEntries()).toMatchObject([{ tabId: 1, tool: 'switch_tab' }]);
      expect(scriptCalls.filter((c) => c.tabId === openedId).map((c) => c.fn)).toContain('clearOverlay');
      expect(scriptCalls.filter((c) => c.tabId === 1).map((c) => c.fn)).toContain('paintOverlay');

      // Refused switch_tab / close_tab / open_tab keep activity on tab 1.
      const badSwitch = await executeTool('switch_tab', { tab: 'T99' }, ctx);
      expect(badSwitch.error).toBe(true);
      expect(activityEntries()).toMatchObject([{ tabId: 1 }]);

      const userClose = await executeTool('close_tab', { tab: 'T2' }, ctx);
      expect(userClose.error).toBe(true);
      expect(activityEntries()).toMatchObject([{ tabId: 1 }]);

      const badOpen = await executeTool('open_tab', { url: 'chrome://settings' }, ctx);
      expect(badOpen.error).toBe(true);
      expect(activityEntries()).toMatchObject([{ tabId: 1 }]);

      const sites = makeSitePolicy('example.com', '');
      const siteRefusedOpen = await executeTool('open_tab', { url: 'https://other.example.com/' }, { ...ctx, sites });
      expect(siteRefusedOpen.error).toBe(true);
      expect(activityEntries()).toMatchObject([{ tabId: 1 }]);

      // offSite open_tab (allowed URL redirects elsewhere) closes the redirected tab and keeps activity on tab 1.
      const origUpdate = chrome.tabs.update;
      chrome.tabs.update = (async (id: number, p: chrome.tabs.UpdateProperties) => {
        const t = await origUpdate(id, p);
        if (t && p.url === 'https://example.com/bounce') t.url = 'https://other.example.com/';
        return t;
      }) as typeof chrome.tabs.update;
      try {
        const offOpen = await executeTool('open_tab', { url: 'https://example.com/bounce' }, { ...ctx, sites });
        expect(offOpen.error).toBe(true);
        expect(offOpen.text).toContain('outside the allowed sites');
        expect(ctx.browser.tabId).toBe(1);
        expect(activityEntries()).toMatchObject([{ tabId: 1 }]);
      } finally {
        chrome.tabs.update = origUpdate;
      }

      // Switch to the AI-opened tab and close it: activity immediately moves back to T1.
      await executeTool('switch_tab', { tab: scope.alias(openedId) }, ctx);
      expect(activityEntries()).toMatchObject([{ tabId: openedId }]);
      scriptCalls.length = 0;
      const closed = await executeTool('close_tab', { tab: scope.alias(openedId) }, ctx);
      expect(closed.error).toBeFalsy();
      expect(ctx.browser.tabId).toBe(1);
      expect(activityEntries()).toMatchObject([{ tabId: 1, tool: 'close_tab' }]);
      expect(scriptCalls.filter((c) => c.tabId === openedId).map((c) => c.fn)).toContain('clearOverlay');
      expect(scriptCalls.filter((c) => c.tabId === 1).map((c) => c.fn)).toContain('paintOverlay');
    } finally {
      await activity.end();
      execSpy.mockRestore();
    }
  });
});
