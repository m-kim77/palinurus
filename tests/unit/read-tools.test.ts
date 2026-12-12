import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: vi.fn(async () => {}), sendCommand: vi.fn(async () => ({})) },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} } },
});

const { executeTool, describeCall } = await import('../../src/lib/agent/tools');
const { currentReadState, endClient, forgetClient, forgetTab, rememberCollected, rememberImages } = await import('../../src/lib/read/store');
const { loadAll } = await import('../../src/lib/read/load-all');
const { stepToCode } = await import('../../src/lib/agent/steps');
type ScrollState = import('../../src/lib/read/injected-read').ScrollState;
type RawImage = import('../../src/lib/read/images').RawImage;
type BrowserController = import('../../src/lib/browser/actions').BrowserController;

const URL_A = 'https://shop.test/list';
const SECRET = 'Hunter2Secret';

interface FakePage {
  url: string;
  token: string;
  text: string;
  images?: RawImage[];
}

/** Just enough of a BrowserController for the read tools that do not act on the page. */
function fakeBrowser(page: FakePage, tabId = 7): BrowserController {
  return {
    tabId,
    tab: async () => ({ url: page.url }),
    readToken: async () => page.token,
    fullText: async (offset = 0, max = 12000, mask?: (s: string) => string) => {
      const t = mask ? mask(page.text) : page.text;
      return { text: max < 0 ? t.slice(offset) : t.slice(offset, offset + max), total: t.length };
    },
    collectImages: async () => ({ url: page.url, token: page.token, images: page.images ?? [] }),
  } as unknown as BrowserController;
}

const ctxFor = (b: BrowserController) => ({ browser: b, folders: [], vision: true, activeSecrets: new Set([SECRET]) });

beforeEach(() => forgetTab(7));

describe('read tool state', () => {
  it('lasts while the tab shows the same document, and is dropped after a navigation or reload', async () => {
    const page = { url: URL_A, token: 't1', text: '' };
    const b = fakeBrowser(page);
    rememberCollected(7, { url: URL_A, token: 't1' }, 'kept');
    rememberImages(7, { url: URL_A, token: 't1' }, []);
    expect(await currentReadState(b)).toMatchObject({ collected: 'kept', images: [] });
    page.token = 't2';
    expect(await currentReadState(b)).toBeUndefined();
    // Dropped for good, even if the old document came back.
    page.token = 't1';
    expect(await currentReadState(b)).toBeUndefined();
  });

  it('starts over when images are listed on another document', async () => {
    rememberCollected(7, { url: URL_A, token: 't1' }, 'kept');
    rememberImages(7, { url: `${URL_A}?p=2`, token: 't9' }, []);
    expect(await currentReadState(fakeBrowser({ url: `${URL_A}?p=2`, token: 't9', text: '' }))).toEqual({ mark: { url: `${URL_A}?p=2`, token: 't9' }, images: [] });
  });
});

describe('read state per client', () => {
  it('keeps each client\'s collected text and image ids apart on one tab, with no client being the chat', async () => {
    const page = { url: URL_A, token: 't1', text: 'Row 40\nRow 41', images: [{ url: 'https://cdn.test/a.jpg', kind: 'img' as const, w: 300, h: 200, inView: true }] };
    const b = fakeBrowser(page);
    rememberCollected(7, { url: URL_A, token: 't1' }, 'Row 1\nRow 2\nRow 3\nRow 40\nRow 41', 'mcp:a');
    const mine = await executeTool('get_page_text', {}, { ...ctxFor(b), clientId: 'mcp:a' });
    const other = await executeTool('get_page_text', {}, { ...ctxFor(b), clientId: 'mcp:b' });
    const chat = await executeTool('get_page_text', {}, ctxFor(b));
    expect(mine.text).toContain('Row 1');
    expect(other.text).not.toContain('Row 1');
    expect(chat.text).not.toContain('Row 1');
    await executeTool('list_images', {}, { ...ctxFor(b), clientId: 'mcp:a' });
    expect((await executeTool('view_images', { ids: ['i1'] }, { ...ctxFor(b), clientId: 'mcp:b' })).text).toMatch(/call list_images first/i);
  });

  it('drops a client\'s state when it disconnects, and every client\'s when the tab closes', async () => {
    const b = fakeBrowser({ url: URL_A, token: 't1', text: '' });
    rememberCollected(7, { url: URL_A, token: 't1' }, 'a', 'mcp:a');
    rememberCollected(7, { url: URL_A, token: 't1' }, 'b', 'mcp:b');
    rememberCollected(7, { url: URL_A, token: 't1' }, 'chat');
    forgetClient('mcp:a');
    expect(await currentReadState(b, 'mcp:a')).toBeUndefined();
    expect((await currentReadState(b, 'mcp:b'))?.collected).toBe('b');
    forgetTab(7);
    expect(await currentReadState(b, 'mcp:b')).toBeUndefined();
    expect(await currentReadState(b)).toBeUndefined();
  });
});

describe('read state housekeeping', () => {
  it('keeps nothing for a client that has disconnected, even from a call still finishing', async () => {
    const b = fakeBrowser({ url: URL_A, token: 't1', text: '' });
    endClient('mcp:gone');
    rememberCollected(7, { url: URL_A, token: 't1' }, 'late', 'mcp:gone');
    expect(await currentReadState(b, 'mcp:gone')).toBeUndefined();
  });

  it('lets one busy client forget its own oldest tabs, not another client\'s', async () => {
    rememberCollected(7, { url: URL_A, token: 't1' }, 'chat text');
    for (let tab = 100; tab < 160; tab++) rememberCollected(tab, { url: URL_A, token: 't1' }, 'x', 'mcp:busy');
    expect((await currentReadState(fakeBrowser({ url: URL_A, token: 't1', text: '' })))?.collected).toBe('chat text');
    expect(await currentReadState(fakeBrowser({ url: URL_A, token: 't1', text: '' }, 100), 'mcp:busy')).toBeUndefined();
    expect((await currentReadState(fakeBrowser({ url: URL_A, token: 't1', text: '' }, 159), 'mcp:busy'))?.collected).toBe('x');
  });

  it('does not drop text a load_all stored while an older entry was being checked', async () => {
    let release!: () => void;
    const slow = { tabId: 7, readToken: () => new Promise<string>((r) => (release = () => r('t2'))) };
    rememberCollected(7, { url: URL_A, token: 't1' }, 'old');
    const checking = currentReadState(slow);
    rememberCollected(7, { url: URL_A, token: 't2' }, 'fresh');
    release();
    await checking;
    expect((await currentReadState(fakeBrowser({ url: URL_A, token: 't2', text: '' })))?.collected).toBe('fresh');
  });
});

describe('get_page_text and search_text over collected text', () => {
  it('read the collected text when it is longer, say so, and mask vault values in it', async () => {
    const page = { url: URL_A, token: 't1', text: 'Row 40\nRow 41' };
    const b = fakeBrowser(page);
    rememberCollected(7, { url: URL_A, token: 't1' }, `Row 1\nRow 2 password ${SECRET}\nRow 40\nRow 41`);
    const out = await executeTool('get_page_text', {}, ctxFor(b));
    expect(out.text).toContain('Row 1');
    expect(out.text).toMatch(/collected/i);
    expect(out.text).not.toContain(SECRET);
    expect(out.text).toContain('••••');
  });

  it('read the live text when it is longer than what was collected', async () => {
    const b = fakeBrowser({ url: URL_A, token: 't1', text: 'Live text that is much longer than the old collection' });
    rememberCollected(7, { url: URL_A, token: 't1' }, 'old');
    const out = await executeTool('get_page_text', {}, ctxFor(b));
    expect(out.text).toContain('Live text');
    expect(out.text).not.toMatch(/collected/i);
  });

  it('search the same text with offsets that get_page_text offset lands on, masked', async () => {
    const text = `Intro\nToken: ${SECRET}\nPrice 10\nPrice 20`;
    const b = fakeBrowser({ url: URL_A, token: 't1', text });
    const found = await executeTool('search_text', { query: 'price', context: 0 }, ctxFor(b));
    expect(found.text).toContain('2 matches');
    const offset = Number(/offset (\d+)/.exec(found.text)?.[1]);
    const read = await executeTool('get_page_text', { offset }, ctxFor(b));
    expect(read.text).toContain('Price 10');
    const leak = await executeTool('search_text', { query: 'token', context: 1 }, ctxFor(b));
    expect(leak.text).not.toContain(SECRET);
    expect(leak.text).toContain('••••');
    const hunt = await executeTool('search_text', { query: 'Hunter2' }, ctxFor(b));
    expect(hunt.text).toMatch(/No matches/);
  });

  it('report a bad pattern as an error with its reason', async () => {
    const out = await executeTool('search_text', { query: '(unclosed', regex: true }, ctxFor(fakeBrowser({ url: URL_A, token: 't', text: 'x' })));
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/regular expression/i);
  });
});

describe('list_images and view_images', () => {
  const images: RawImage[] = [
    { url: `https://cdn.test/a.jpg?sig=1&token=${SECRET}`, kind: 'img', w: 300, h: 200, alt: `photo of ${SECRET}`, inView: true },
    { url: 'https://cdn.test/b.jpg', kind: 'img', w: 300, h: 200, inView: false },
  ];

  it('mask vault values in alt text and URLs', async () => {
    const out = await executeTool('list_images', {}, ctxFor(fakeBrowser({ url: URL_A, token: 't1', text: '', images })));
    expect(out.text).toContain('i1 ');
    expect(out.text).toContain('i2 ');
    expect(out.text).not.toContain(SECRET);
  });

  it('refuse ids without a list for this page, unknown ids, and models without vision', async () => {
    const page = { url: URL_A, token: 't1', text: '', images };
    const b = fakeBrowser(page);
    expect((await executeTool('view_images', { ids: ['i1'] }, ctxFor(b))).text).toMatch(/call list_images first/i);
    await executeTool('list_images', {}, ctxFor(b));
    expect((await executeTool('view_images', { ids: ['i9'] }, ctxFor(b))).text).toMatch(/not in the latest list_images|None of/i);
    expect((await executeTool('view_images', { ids: [] }, ctxFor(b))).error).toBe(true);
    expect((await executeTool('view_images', { ids: ['i1'] }, { ...ctxFor(b), vision: false })).text).toMatch(/vision/);
    // A navigation drops the ids.
    page.token = 't2';
    expect((await executeTool('view_images', { ids: ['i1'] }, ctxFor(b))).text).toMatch(/call list_images first/i);
  });
});

describe('load_all loop', () => {
  /** A page whose list grows by 10 rows at each settle until `rounds` growths, showing `window` rows at a time (virtualized). */
  function growingPage(opts: { growths: number; window: number; rowPx?: number }) {
    const rowPx = opts.rowPx ?? 50;
    const client = 200;
    let rows = 10;
    let grown = 0;
    let top = 0;
    let token = 'tok';
    let url = URL_A;
    const height = () => rows * rowPx;
    const state = (): ScrollState => ({ token, url, height: height(), top, client, atBottom: top + client >= height() - 2, atTop: top <= 2, scroller: 'div#feed' });
    const b = {
      tabId: 7,
      tab: async () => ({ url }),
      scrollStep: async (mode: string) => {
        if (mode === 'top') top = 0;
        if (mode === 'bottom') top = Math.max(0, height() - client);
        if (mode === 'step') top = Math.min(height() - client, top + Math.round(client * 0.85));
        return state();
      },
      fullText: async () => {
        const first = Math.floor(top / rowPx);
        const shown = Array.from({ length: Math.min(opts.window, rows - first) }, (_, i) => `Row ${first + i + 1}`);
        return { text: shown.join('\n'), total: 0 };
      },
      settle: async () => {
        if (grown < opts.growths) {
          rows += 10;
          grown++;
        }
      },
    };
    return { b: b as unknown as BrowserController, navigate: () => ((token = 'other'), (url = `${URL_A}/next`)) };
  }

  it('stops after two rounds without growth and keeps rows a virtualized list dropped', async () => {
    const { b } = growingPage({ growths: 2, window: 5 });
    const run = await loadAll(b, { maxRounds: 20, maxSeconds: 30, fromTop: false, direction: 'down' as const });
    expect(run.reason).toBe('end reached');
    expect(run.heightBefore).toBe(500);
    expect(run.heightAfter).toBe(1500);
    const rows = run.collected.lines;
    expect(rows[0]).toBe('Row 1');
    expect(rows).toContain('Row 30');
    expect(new Set(rows).size).toBe(30);
  });

  it('stops at the round limit', async () => {
    const { b } = growingPage({ growths: 100, window: 5 });
    const run = await loadAll(b, { maxRounds: 2, maxSeconds: 30, fromTop: false, direction: 'down' as const });
    expect(run.reason).toBe('round limit');
    expect(run.rounds).toBe(2);
  });

  it('stops when the page navigates away', async () => {
    const page = growingPage({ growths: 100, window: 5 });
    const settle = (page.b as unknown as { settle: () => Promise<void> }).settle;
    (page.b as unknown as { settle: () => Promise<void> }).settle = async () => {
      await settle();
      page.navigate();
    };
    const run = await loadAll(page.b, { maxRounds: 20, maxSeconds: 30, fromTop: false, direction: 'down' as const });
    expect(run.reason).toBe('page navigated');
  });
});

describe('load_all labels and export', () => {
  it('has labels for the four tools', () => {
    expect(describeCall('load_all', {})).toMatch(/불러오기|Load/);
    expect(describeCall('search_text', { query: 'price' })).toContain('price');
    expect(describeCall('list_images', {})).not.toBe('list_images');
    expect(describeCall('view_images', { ids: ['i1', 'i2'] })).toContain('i1, i2');
  });

  it('exports load_all as a scroll-to-the-end loop', () => {
    const code = stepToCode({ action: 'load_all', amount: 7, seconds: 30 });
    expect(code).toContain('round < 7');
    expect(code).toContain('scrollTo(0, el.scrollHeight)');
    expect(code).toContain('networkidle');
  });

  it('records and exports the new arguments of load_all', async () => {
    const { loadAllStep } = await import('../../src/lib/agent/read-tools');
    const { loadAllArgs } = await import('../../src/lib/read/limits');
    expect(loadAllStep(loadAllArgs({}))).toEqual({ action: 'load_all', amount: 20, seconds: 30 });
    expect(loadAllStep(loadAllArgs({ from_top: true }))).toMatchObject({ fromTop: true });
    const up = loadAllStep(loadAllArgs({ direction: 'up', max_rounds: 4 }));
    expect(up).toMatchObject({ value: 'up', amount: 4 });
    const code = stepToCode(up);
    expect(code).toContain('scrollTo(0, 0)');
    expect(code).toMatch(/upward/);
  });
});
