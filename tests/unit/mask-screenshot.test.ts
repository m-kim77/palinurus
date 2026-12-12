import { describe, expect, it, vi } from 'vitest';

const captured: string[] = [];
let scriptingWorks = true;
/** What each frame the scripts ran in says of itself (the top page first), and Chrome's error pages among the frames. */
type Layout = import('../../src/lib/browser/injected-shot-frames').FrameLayout;
let layouts: Layout[] = [{ path: [], shown: [] }];
let errorFrames: { frame: { url: string; unreachableUrl?: string } }[] = [];
/** The frames (by index in `layouts`) whose document the hiding script ran in; all when unset. */
let hiddenIn: number[] | undefined;
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async (_t: unknown, method: string) => (captured.push(method), { data: 'AAAA' }), getTargets: async () => [] },
  scripting: {
    executeScript: async ({ func }: { func: { name: string } }) => {
      if (!scriptingWorks) throw new Error('Cannot access contents of the page');
      // The CAPTCHA probe that runs before every picture: none shown.
      if (func.name === 'captchaProbe') return [{ frameId: 0, result: { url: 'https://shop.test/', title: '', frames: [], widgets: [], cfMarkers: [], plain: [] } }];
      if (func.name === 'frameLayout') return layouts.map((result, i) => ({ frameId: i, result }));
      return layouts.map((_, i) => ({ frameId: i, result: 0 })).filter((r) => !hiddenIn || hiddenIn.includes(r.frameId));
    },
  },
  tabs: { get: async () => ({ id: 3, url: 'https://shop.test/' }), onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
  runtime: { id: 'ext', lastError: undefined },
});
const { debuggerManager } = await import('../../src/lib/browser/debugger');
vi.spyOn(debuggerManager, 'send').mockImplementation(async (_tab: number, method: string) => {
  captured.push(method);
  // As Chrome answers: the in-process frame tree, then the picture.
  if (method === 'Page.getFrameTree') return { frameTree: { frame: { url: 'https://shop.test/' }, childFrames: errorFrames } } as never;
  return { data: 'AAAA' } as never;
});
const { BrowserController } = await import('../../src/lib/browser/actions');
const { screenshotTool } = await import('../../src/lib/agent/screenshot-tool');

describe('screenshot fails closed', () => {
  it('returns no picture, and says why, when the script that hides secret and password fields cannot run', async () => {
    scriptingWorks = false;
    captured.length = 0;
    const out = await screenshotTool(new BrowserController(3), {}, []);
    expect(out.images ?? []).toEqual([]);
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/not taken/i);
    expect(captured).not.toContain('Page.captureScreenshot');
  });

  it('takes the picture when the script ran', async () => {
    scriptingWorks = true;
    const out = await screenshotTool(new BrowserController(3), {}, []);
    expect(out.images?.length).toBe(1);
  });

  it('takes no picture while a frame shown on the page is one the script did not run in', async () => {
    scriptingWorks = true;
    // The top page shows two frames; the script ran in the first only (Chrome left the other out without an error).
    layouts = [
      { path: [], shown: [{ index: 0, src: 'https://shop.test/own' }, { index: 1, src: 'https://login.other.test/form' }] },
      { path: [0], shown: [] },
    ];
    captured.length = 0;
    const out = await screenshotTool(new BrowserController(3), {}, []);
    expect(out.images ?? []).toEqual([]);
    expect(out.text).toMatch(/not taken.*frame shown on the page \(from https:\/\/login\.other\.test\)/i);
    expect(captured).not.toContain('Page.captureScreenshot');

    // Chrome's own error page there (a refused load) holds no field of the site: the picture is taken.
    errorFrames = [{ frame: { url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://login.other.test/form' } }];
    expect((await screenshotTool(new BrowserController(3), {}, [])).images?.length).toBe(1);
    errorFrames = [];

    // A frame the top page does not show (hidden, or too small for a field) is not listed there and does not stop it.
    layouts = [{ path: [], shown: [{ index: 0, src: 'https://shop.test/own' }] }, { path: [0], shown: [] }];
    expect((await screenshotTool(new BrowserController(3), {}, [])).images?.length).toBe(1);

    // A frame that loaded after the hiding script ran answers the layout script, but was not hidden.
    layouts = [
      { path: [], shown: [{ index: 0, src: 'https://login.other.test/form' }] },
      { path: [0], shown: [] },
    ];
    hiddenIn = [0];
    expect((await screenshotTool(new BrowserController(3), {}, [])).text).toMatch(/frame shown on the page \(from https:\/\/login\.other\.test\)/);
    hiddenIn = undefined;
    // The top page itself moved on to another document after it ran.
    const { layoutsOfHidden } = await import('../../src/lib/browser/shot-frames');
    expect(layoutsOfHidden([{ frameId: 0, documentId: 'A', result: 0 }], [{ frameId: 0, documentId: 'B', result: { path: [], shown: [] } }])).toBeNull();
    expect(layoutsOfHidden([{ frameId: 0, documentId: 'A', result: 0 }], [{ frameId: 0, documentId: 'A', result: { path: [], shown: [] } }])).toEqual([{ path: [], shown: [] }]);

    // A frame that cannot tell where it sits stops it.
    layouts = [{ path: [], shown: [] }, { path: null, shown: [] }];
    expect((await screenshotTool(new BrowserController(3), {}, [])).text).toMatch(/could not be told/);
    layouts = [{ path: [], shown: [] }];
  });
});
