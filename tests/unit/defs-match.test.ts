import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: { onCreated: { addListener: () => {} }, onUpdated: { addListener: () => {}, removeListener: () => {} }, onRemoved: { addListener: () => {}, removeListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
  scripting: { executeScript: async () => [{ result: undefined }] },
  storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
});
const { executeTool, getToolDefs } = await import('../../src/lib/agent/tools');
const { readStorageArgs, storageText } = await import('../../src/lib/recon/storage');
const { stepToCode } = await import('../../src/lib/agent/steps');
const { RECON_TOOLS } = await import('../../src/lib/agent/recon-defs');

setLang('en');

/** What the tool definitions tell a model matches what the tools do. */
const defsFor = (extra: object) => getToolDefs({ folders: [], vision: true, ...extra });
const def = (defs: { name: string }[], name: string) => defs.find((d) => d.name === name) as { name: string; description: string; parameters: { properties: Record<string, { description?: string; enum?: string[]; items?: { description?: string } }> } } | undefined;
const vault = [{ key: 'shop_pw', label: 'Shop password', kind: 'secret' as const, origins: ['https://shop.test'], value: 'x' }];

describe('fill_form', () => {
  it('documents saved values when the vault is offered, and only then', () => {
    const withVault = JSON.stringify(def(defsFor({ vault }), 'fill_form'));
    expect(withVault).toMatch(/saved/);
    expect(withVault).toMatch(/fill_saved/);
    expect(JSON.stringify(def(defsFor({ vaultLocked: true }), 'fill_form'))).toMatch(/saved/);
    expect(JSON.stringify(def(defsFor({}), 'fill_form'))).not.toMatch(/saved/);
  });
});

describe('list_requests and get_request', () => {
  it('come with the recon group even when QA is off, since recon tools take their ids', async () => {
    const names = defsFor({ toolGroups: { recon: true, qa: false } }).map((d) => d.name);
    expect(names).toContain('list_requests');
    expect(names).toContain('get_request');
    const b = { tabId: 7, tab: async () => ({ url: 'https://shop.test/' }) };
    const r = await executeTool('get_request', { id: 'nope' }, { browser: b as never, folders: [], vision: true, toolGroups: { recon: true, qa: false } });
    expect(r.text).not.toMatch(/turned off/);
  });

  it('stay off with both groups off', async () => {
    expect(defsFor({ toolGroups: {} }).map((d) => d.name)).not.toContain('list_requests');
    const r = await executeTool('list_requests', {}, { browser: { tabId: 7 } as never, folders: [], vision: true, toolGroups: {} });
    expect(r.text).toMatch(/turned off/);
  });
});

describe('get_storage kinds', () => {
  const input = {
    cookies: [{ name: 'sid', value: 'v', domain: 'shop.test', path: '/', expires: -1, size: 4, httpOnly: true, secure: true }],
    items: [
      { origin: 'https://shop.test', area: 'local' as const, key: 'theme', value: 'dark' },
      { origin: 'https://shop.test', area: 'session' as const, key: 'step', value: '2' },
    ],
    notes: [],
  };

  it('takes "storage" for local and session storage, without cookies, and offers it', () => {
    const args = readStorageArgs({ kind: 'storage' });
    expect(args.kind).toBe('storage');
    const text = storageText(input, args, { rawFor: () => true, now: 0, https: true });
    expect(text).not.toMatch(/sid/);
    expect(text).toMatch(/theme/);
    expect(text).toMatch(/step/);
    expect(def(RECON_TOOLS, 'get_storage')?.parameters.properties.kind.enum).toContain('storage');
  });
});

describe('an exported load_all step', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Runs the exported lines with a stand-in `page` whose evaluate runs the function here, on a fake document. */
  async function runExport(code: string, doc: object, opts: { now?: () => number } = {}) {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    const run = new AsyncFunction('page', 'Date', code);
    const page = {
      evaluate: async (fn: (a?: unknown) => unknown, arg?: unknown) => fn(arg),
      waitForLoadState: async () => {},
      waitForFunction: async (fn: (a?: unknown) => unknown, arg?: unknown) => {
        if (!fn(arg)) throw new Error('timeout');
      },
      waitForTimeout: async () => {},
    };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('getComputedStyle', (el: { overflowY?: string }) => ({ overflowY: el.overflowY ?? 'visible' }));
    const FakeDate = { now: opts.now ?? (() => 0) };
    await run(page, FakeDate);
  }

  /** A scroller that grows by `grow` px when scrolled to its end, `times` times. */
  function scroller(times: number, grow = 500, overflowY = 'auto') {
    let height = 1000;
    let grown = 0;
    const el = {
      overflowY,
      clientHeight: 400,
      scrolls: 0,
      get scrollHeight() {
        return height;
      },
      scrollTo(_x: number, y: number) {
        el.scrolls++;
        if (y >= height - el.clientHeight && grown < times) {
          grown++;
          height += grow;
        }
      },
    };
    return el;
  }

  it('scrolls a feed inside a scrolling element, not only the document', async () => {
    const root = { clientHeight: 800, scrollHeight: 800, scrollTo: vi.fn() };
    const feed = scroller(3);
    await runExport(stepToCode({ action: 'load_all', amount: 20, seconds: 30 }), { scrollingElement: root, documentElement: root, querySelectorAll: () => [feed] });
    expect(feed.scrollHeight).toBe(1000 + 3 * 500);
    expect(feed.scrolls).toBeGreaterThanOrEqual(4);
  });

  it('keeps to its time limit', async () => {
    const root = scroller(1000, 500, 'visible');
    let clock = 0;
    await runExport(stepToCode({ action: 'load_all', amount: 100, seconds: 5 }), { scrollingElement: root, documentElement: root, querySelectorAll: () => [] }, { now: () => (clock += 1000) });
    expect(root.scrolls).toBeLessThan(10);
  });

  it('waits for new rows to come in after each scroll instead of reading the height at once', () => {
    const code = stepToCode({ action: 'load_all', amount: 7, seconds: 30 });
    expect(code).toContain('waitForFunction');
  });
});
