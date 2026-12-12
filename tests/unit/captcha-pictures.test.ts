import { beforeEach, describe, expect, it, vi } from 'vitest';

// While a CAPTCHA is shown, no picture of the page goes to a model: not the screenshot tool, not the
// picture after an action, not view_images. The probe reports the page's structure only.

const sent: string[] = [];
vi.mock('../../src/lib/browser/debugger', () => ({
  CommandTimeoutError: class extends Error {},
  debuggerManager: {
    onEvent: () => {},
    onDetach: () => {},
    attach: async () => {},
    setFocusEmulation: async () => {},
    send: async (_tab: number, method: string) => {
      sent.push(method);
      return method === 'Page.captureScreenshot' ? { data: 'PICTURE' } : {};
    },
  },
}));

type Probe = import('../../src/lib/read/captcha').CaptchaProbe;
const NONE: Probe = { url: 'https://shop.example.com/', origin: 'https://shop.example.com', title: 'Shop', frames: [], widgets: [], cfMarkers: [], plain: [] };
const HCAPTCHA: Probe = { ...NONE, widgets: [{ className: 'h-captcha', id: '', hasSitekey: true, size: '', visible: true }] };
const PLAIN: Probe = { ...NONE, plain: [{ token: 'tok-0', name: 'captcha_code', id: 'captcha_code', label: 'Security code', placeholder: '', imageNear: true, visible: true, secretLike: false }] };

let probe: Probe | 'fails' = NONE;
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } },
  tabs: { onCreated: { addListener: () => {} }, onReplaced: { addListener: () => {}, removeListener: () => {} }, get: async () => ({ id: 7, url: 'https://shop.example.com/', title: 'Shop' }) },
  scripting: {
    executeScript: vi.fn(async ({ func }: { func: { name: string } }) => {
      if (func.name === 'captchaProbe') {
        if (probe === 'fails') throw new Error('Cannot access contents of the page');
        return [{ frameId: 0, result: probe }];
      }
      if (func.name === 'frameLayout') return [{ frameId: 0, result: { path: [], shown: [] } }];
      // maskDomSecrets, restoreDomSecrets and the rest: nothing to hide.
      return [{ frameId: 0, result: 0 }];
    }),
  },
});

const { BrowserController } = await import('../../src/lib/browser/actions');
const { CaptchaWithheld } = await import('../../src/lib/read/captcha');
const { executeTool } = await import('../../src/lib/agent/tools');
const { rememberImages } = await import('../../src/lib/read/store');

beforeEach(() => {
  sent.length = 0;
  probe = NONE;
});

describe('pictures of the page while a CAPTCHA is shown', () => {
  it('the screenshot is not taken while a widget or an image CAPTCHA is shown', async () => {
    const b = new BrowserController(7);
    expect(await b.screenshot()).toBe('data:image/jpeg;base64,PICTURE');
    for (const p of [HCAPTCHA, PLAIN]) {
      probe = p;
      sent.length = 0;
      await expect(b.screenshot()).rejects.toBeInstanceOf(CaptchaWithheld);
      expect(sent).not.toContain('Page.captureScreenshot');
    }
  });

  it('a page that cannot be checked gives no picture either', async () => {
    probe = 'fails';
    await expect(new BrowserController(7).screenshot()).rejects.toThrow(/No picture given/);
    expect(sent).not.toContain('Page.captureScreenshot');
  });

  it('the screenshot tool says a CAPTCHA is waiting for the user and gives no picture', async () => {
    probe = PLAIN;
    for (const args of [{}, { overview: true }, { part: 1 }]) {
      const out = await executeTool('screenshot', args, { browser: new BrowserController(7), folders: [], vision: true });
      expect(out.images ?? []).toEqual([]);
      expect(out.text).toMatch(/^No picture given: a CAPTCHA \(image CAPTCHA\) is shown on this page and is waiting for the user/);
    }
    expect(sent).not.toContain('Page.captureScreenshot');
  });

  it('the page after an action carries no picture, and says why', async () => {
    probe = HCAPTCHA;
    const b = new BrowserController(7);
    const fake = Object.assign(Object.create(b), {
      tab: async () => ({ id: 7, url: 'https://shop.example.com/', title: 'Shop' }),
      snapshotText: async () => 'URL: https://shop.example.com/\n[1] button "Next"',
      snapshot: undefined,
      scroll: async () => {},
      settle: async () => {},
    });
    const out = await executeTool('scroll', { direction: 'down' }, { browser: fake, folders: [], vision: true });
    expect(out.images ?? []).toEqual([]);
    expect(out.text).toMatch(/No picture given: a CAPTCHA \(hCaptcha\) is shown on this page/);
    expect(sent).not.toContain('Page.captureScreenshot');
  });

  it('view_images gives no picture while a CAPTCHA is shown', async () => {
    probe = PLAIN;
    const b = Object.assign(Object.create(new BrowserController(7)), {
      tab: async () => ({ id: 7, url: 'https://shop.example.com/' }),
      readToken: async () => 't1',
    });
    rememberImages(7, { url: 'https://shop.example.com/', token: 't1' }, [{ id: 'i1', url: 'https://shop.example.com/captcha.png', kind: 'img', w: 160, h: 60, inView: true }] as never);
    const out = await executeTool('view_images', { ids: ['i1'] }, { browser: b, folders: [], vision: true });
    expect(out.images ?? []).toEqual([]);
    expect(out.text).toMatch(/^No picture given: a CAPTCHA \(image CAPTCHA\) is shown on this page/);
  });
});
