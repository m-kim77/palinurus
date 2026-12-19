import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings } from '../../src/lib/settings-store';
import { stepToCode, toPlaywright } from '../../src/lib/agent/steps';

const cdpCalls: { method: string; params: any }[] = [];
const removedTabs: number[] = [];
const mockTabs = new Map<number, { id: number; url: string; title: string; status: string; windowId: number; index: number }>();

vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async (_t: any, method: string, params: any) => {
      cdpCalls.push({ method, params });
      if (method === 'Runtime.evaluate') {
        if (params.expression === 'throw_err') return { exceptionDetails: { text: 'Boom' } };
        if (params.expression === 'long_str') return { result: { type: 'string', value: 'x'.repeat(5000) } };
        return { result: { type: 'number', value: 42 } };
      }
      return {};
    }),
  },
  tabs: {
    onCreated: { addListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: vi.fn(async (id: number) => {
      const t = mockTabs.get(id);
      if (!t) throw new Error('missing tab');
      return t;
    }),
    create: vi.fn(async (opts: any) => {
      const id = Math.max(10, ...mockTabs.keys()) + 1;
      const t = { id, url: opts.url ?? 'about:blank', title: 'New', status: 'complete', windowId: 1, index: 1 };
      mockTabs.set(id, t);
      return t;
    }),
    update: vi.fn(async (id: number, patch: any) => {
      const t = mockTabs.get(id);
      if (t && patch.url) t.url = patch.url;
      return t;
    }),
    remove: vi.fn(async (id: number) => {
      removedTabs.push(id);
      mockTabs.delete(id);
    }),
    goForward: vi.fn(async () => {}),
    goBack: vi.fn(async () => {}),
    reload: vi.fn(async () => {}),
  },
  scripting: {
    executeScript: vi.fn(async () => [{ result: undefined }]),
  },
  storage: {
    local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
  },
});

const { getToolDefs, READ_ONLY } = await import('../../src/lib/agent/tool-defs');
const { executeTool } = await import('../../src/lib/agent/tools');
const { consoleLog } = await import('../../src/lib/browser/console');
const { TabScope } = await import('../../src/lib/browser/tabscope');
const { BrowserController } = await import('../../src/lib/browser/actions');

beforeEach(() => {
  cdpCalls.length = 0;
  removedTabs.length = 0;
  mockTabs.clear();
  consoleLog.clear();
  mockTabs.set(1, { id: 1, url: 'https://example.com/1', title: 'One', status: 'complete', windowId: 1, index: 0 });
  mockTabs.set(2, { id: 2, url: 'https://example.com/2', title: 'Two', status: 'complete', windowId: 1, index: 1 });
});

describe('tool groups and linkCheck migration', () => {
  it('migrates legacy linkCheck into toolGroups.qa and keeps qa/dev off by default in chat', () => {
    expect(normalizeSettings({ linkCheck: false }).toolGroups).toEqual({ qa: false });
    expect(normalizeSettings({ linkCheck: true }).toolGroups).toEqual({ qa: true });
    expect(normalizeSettings({ toolGroups: { qa: false, dev: true }, linkCheck: true }).toolGroups).toEqual({ qa: false, dev: true });

    const defaultChat = getToolDefs({ vision: false }).map((d) => d.name);
    expect(defaultChat).not.toContain('check_links');
    expect(defaultChat).not.toContain('check_accessibility');
    expect(defaultChat).not.toContain('get_console');
    expect(defaultChat).not.toContain('evaluate_js');
    // 17 before the read bundle, which added load_all, search_text and list_images (view_images needs vision); get_html made 21;
    // run_steps and fill_form made 23. ask_page is offered only with a model connection for the reader.
    expect(defaultChat.length).toBeLessThanOrEqual(23);
    expect(defaultChat).toContain('get_html');
    expect(defaultChat).toEqual(expect.arrayContaining(['run_steps', 'fill_form']));
    expect(defaultChat).not.toContain('ask_page');
    expect(READ_ONLY.has('run_steps')).toBe(false);
    expect(READ_ONLY.has('fill_form')).toBe(false);

    const withQa = getToolDefs({ vision: false, toolGroups: { qa: true } }).map((d) => d.name);
    expect(withQa).toEqual(expect.arrayContaining(['check_links', 'check_accessibility', 'get_console']));
    expect(withQa).not.toContain('evaluate_js');

    // The recon group: off by default, nine tools when on, the ones that send nothing read-only; with
    // list_requests and get_request (which QA also brings), since its tools take their request ids.
    expect(normalizeSettings({ toolGroups: { recon: true } }).toolGroups).toEqual({ recon: true });
    const recon = ['resend_request', 'endpoint_map', 'check_security_headers', 'get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames', 'compare_access'];
    const requests = ['list_requests', 'get_request'];
    for (const n of [...recon, ...requests]) expect(defaultChat).not.toContain(n);
    const withRecon = getToolDefs({ vision: false, toolGroups: { recon: true } }).map((d) => d.name);
    expect(withRecon.length - defaultChat.length).toBe(recon.length + requests.length);
    expect(withRecon).toEqual(expect.arrayContaining([...recon, ...requests]));
    for (const n of ['endpoint_map', 'check_security_headers', 'get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames']) expect(READ_ONLY.has(n)).toBe(true);
    expect(READ_ONLY.has('resend_request')).toBe(false);
    expect(READ_ONLY.has('compare_access')).toBe(false);

    const withDev = getToolDefs({ vision: false, toolGroups: { dev: true } }).map((d) => d.name);
    expect(withDev).toContain('evaluate_js');

    // READ_ONLY includes the new read-only tools and excludes mutating tools
    expect(READ_ONLY.has('find')).toBe(true);
    expect(READ_ONLY.has('go_forward')).toBe(true);
    expect(READ_ONLY.has('reload')).toBe(true);
    expect(READ_ONLY.has('get_console')).toBe(true);
    expect(READ_ONLY.has('get_html')).toBe(true);
    expect(READ_ONLY.has('drag')).toBe(false);
    expect(READ_ONLY.has('evaluate_js')).toBe(false);
    expect(READ_ONLY.has('close_tab')).toBe(false);
    // view_images sends requests for images the tab has not loaded: a look-only run does not get it.
    expect(READ_ONLY.has('view_images')).toBe(false);
    expect(getToolDefs({ vision: true, readOnly: true }).map((d) => d.name)).not.toContain('view_images');
  });
});

describe('close_tab safety rules', () => {
  it('closes AI-opened tabs but refuses user-picked tabs and the last remaining tab', async () => {
    const aliases = new Map<number, number>();
    const scope = new TabScope([1, 2], 1, aliases);

    // User-picked tab T2 cannot be closed
    await expect(scope.close(2)).rejects.toThrow(/never one the user picked/);
    expect(removedTabs).toEqual([]);

    // Open a new AI tab (T3), then close it from a fresh TabScope sharing the same closable set (simulating next chat turn / MCP call)
    const closable = new Set<number>();
    const scope1 = new TabScope([1, 2], 1, aliases, { closable });
    const openedId = await scope1.open('https://example.com/opened');
    expect(scope1.all()).toContain(openedId);

    const scope2 = new TabScope(scope1.all(), scope1.current, aliases, { closable });
    vi.mocked(chrome.scripting.executeScript).mockResolvedValueOnce([
      { result: { url: 'https://example.com/1', title: 'One', scrollY: 0, scrollHeight: 600, viewportHeight: 600, viewportWidth: 800, elements: [], omitted: 0, text: 'One', textTruncated: false } },
    ] as any);
    const closed = await executeTool('close_tab', { tab: scope2.alias(openedId) }, { browser: scope2.browser(), tabs: scope2, vision: false });
    expect(closed.error).toBeFalsy();
    expect(removedTabs).toEqual([openedId]);
    expect(scope2.all()).not.toContain(openedId);
    expect(closed.step?.action).toBe('close_tab');

    // Single-tab scope cannot close the last tab
    const single = new TabScope([1], 1, new Map());
    await expect(single.close(1)).rejects.toThrow(/last remaining/);
  });
});

describe('get_console, find, evaluate_js, go_forward, reload, drag', () => {
  it('get_console queries buffered entries with level/query/length caps', async () => {
    consoleLog.entries.push(
      { id: 1, tabId: 1, at: 1, level: 'error', source: 'exception', text: 'TypeError: null is not an object', url: 'https://example.com/app.js', line: 10 },
      { id: 2, tabId: 1, at: 2, level: 'warning', source: 'console', text: 'console.warning: deprecated api' },
      { id: 3, tabId: 2, at: 3, level: 'error', source: 'console', text: 'other tab error' },
    );
    const b = { tabId: 1 } as any;
    const off = await executeTool('get_console', {}, { browser: b, vision: false });
    expect(off.error).toBe(true);

    const errs = await executeTool('get_console', { level: 'error' }, { browser: b, vision: false, toolGroups: { qa: true } });
    expect(errs.text).toContain('TypeError');
    expect(errs.text).not.toContain('deprecated');
    expect(errs.text).not.toContain('other tab');
  });

  it('keeps the last 300 script runs and does not restore cleared pending entries', () => {
    for (let i = 0; i <= 300; i++) consoleLog.startScript(1, 'manual', String(i))('ok');
    expect(consoleLog.scripts).toHaveLength(300);
    expect(consoleLog.scripts[0]?.code).toBe('1');
    const finish = consoleLog.startScript(1, 'AI', '1+1');
    consoleLog.clear();
    finish('2');
    expect(consoleLog.scripts).toHaveLength(0);
  });

  it('evaluate_js requires dev group and always confirms with the user showing code', async () => {
    const b = new BrowserController(1);
    const disabled = await executeTool('evaluate_js', { expression: '1+1' }, { browser: b, vision: false });
    expect(disabled.error).toBe(true);

    // Fails closed if dev group is on without interactive confirmation
    const unattended = await executeTool('evaluate_js', { expression: '1+1' }, { browser: b, vision: false, toolGroups: { dev: true } });
    expect(unattended.error).toBe(true);

    const seen: string[] = [];
    const declined = await executeTool(
      'evaluate_js',
      { expression: 'document.title' },
      {
        browser: b,
        
        vision: false,
        toolGroups: { dev: true },
        confirmEval: async (expr) => {
          seen.push(expr);
          return false;
        },
      },
    );
    expect(seen).toEqual(['document.title']);
    expect(declined.declined).toBe(true);
    expect(consoleLog.scripts).toHaveLength(0);

    const ok = await executeTool(
      'evaluate_js',
      { expression: 'long_str' },
      {
        browser: b,
        
        vision: false,
        toolGroups: { dev: true },
        confirmEval: async () => true,
      },
    );
    expect(ok.error).toBeFalsy();
    expect(ok.text).toContain('truncated');
    expect(consoleLog.scripts).toMatchObject([{ source: 'AI', code: 'long_str', failed: false }]);
  });

  it('drag uses CDP mouse steps for regular elements and dispatchDragEvent for draggable=true', async () => {
    const b = new BrowserController(1);
    const execMock = vi.mocked(chrome.scripting.executeScript);
    // Pointer drag (draggable: false)
    execMock.mockResolvedValueOnce([{ result: { ok: true, x: 10, y: 20, tag: 'div', draggable: false, target: { role: 'slider', name: 'Volume', tag: 'div' } } }] as any);
    await b.drag(1, { dx: 100, dy: 0 });
    expect(cdpCalls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed')).toBe(true);
    expect(cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved' && c.params.buttons === 1).length).toBe(8);
    expect(cdpCalls.some((c) => c.method === 'Input.dispatchDragEvent')).toBe(false);

    // HTML5 drag (draggable: true)
    cdpCalls.length = 0;
    execMock
      .mockResolvedValueOnce([{ result: { ok: true, x: 10, y: 20, tag: 'div', draggable: true, target: { role: 'generic', name: 'Card A', tag: 'div' } } }] as any)
      .mockResolvedValueOnce([{ result: { ok: true, x: 200, y: 20, tag: 'div', draggable: false, target: { role: 'generic', name: 'Done', tag: 'div' } } }] as any);
    await b.drag(1, { toRef: 2 });
    expect(cdpCalls.some((c) => c.method === 'Input.setInterceptDrags' && c.params.enabled === true)).toBe(true);
    expect(cdpCalls.some((c) => c.method === 'Input.dispatchDragEvent' && c.params.type === 'drop')).toBe(true);
    expect(cdpCalls.some((c) => c.method === 'Input.setInterceptDrags' && c.params.enabled === false)).toBe(true);
  });

  it('exports forward, reload, close_tab and dragTo steps to Playwright code', () => {
    expect(stepToCode({ action: 'forward' })).toBe('await page.goForward();');
    expect(stepToCode({ action: 'reload' })).toBe('await page.reload();');
    expect(
      stepToCode({
        action: 'drag',
        target: { role: 'button', name: 'Card 1', tag: 'button' },
        toTarget: { role: 'button', name: 'Column 2', tag: 'button' },
      }),
    ).toBe('await page.getByRole("button", { name: "Card 1", exact: true }).dragTo(page.getByRole("button", { name: "Column 2", exact: true }));');

    const spec = toPlaywright(
      [{ title: 'tabs', text: 'tabs', status: 'pass', verdict: '', steps: [{ action: 'close_tab', value: 'T2' }] }],
      { model: 'm', startedAt: 1000 },
    );
    expect(spec).toContain('await closing.close()');
    expect(spec).toContain('if (page === closing)');
  });

  it('asks for click confirmation before dragging onto a risky drop target (isRiskyLabel)', async () => {
    const dragged: any[] = [];
    const asked: { what: string; kind: string }[] = [];
    const b = {
      tabId: 1,
      tab: async () => ({ id: 1, url: 'https://app.example.com/board' }),
      describe: async (ref: number) => (ref === 2 ? { role: 'region', name: 'Delete / Trash', tag: 'div' } : { role: 'button', name: 'Card', tag: 'div' }),
      drag: async (from: number, opts: any) => {
        dragged.push({ from, opts });
        return 'Dragged';
      },
      settle: async () => {},
      snapshot: async () => ({ url: 'https://app.example.com/board', title: '', scrollY: 0, scrollHeight: 100, viewportHeight: 100, viewportWidth: 100, elements: [], omitted: 0, text: '', textTruncated: false }),
    } as any;

    const out = await executeTool(
      'drag',
      { from_ref: 1, to_ref: 2 },
      {
        browser: b,
        
        vision: false,
        confirm: async (what, kind) => {
          asked.push({ what, kind });
          return false;
        },
      },
    );
    expect(asked).toEqual([{ what: 'Delete / Trash', kind: 'click' }]);
    expect(out.declined).toBe(true);
    expect(dragged).toEqual([]);
  });

  it('times out evaluate_js when Runtime.evaluate never resolves (e.g. hanging Promise)', async () => {
    const b = new BrowserController(1);
    const sendCmd = vi.mocked(chrome.debugger.sendCommand);
    const orig = sendCmd.getMockImplementation() as ((t: any, m: string, p?: any) => Promise<any>) | undefined;
    sendCmd.mockImplementation(async (_t: any, method: string, params?: any) => {
      if (method === 'Runtime.evaluate' && params?.expression === 'new Promise(() => {})') {
        return new Promise(() => {});
      }
      return orig ? orig(_t, method, params) : {};
    });
    try {
      await expect(b.evaluateJs('new Promise(() => {})', 4000, undefined, 40)).rejects.toThrow(/timed out|시간 초과/i);
    } finally {
      if (orig) sendCmd.mockImplementation(orig);
    }
  });
});
