import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

// The controller runs the pixel check right before it puts a value in, ticks or chooses; a hidden
// verdict throws before anything is typed, pressed or changed.

let hiddenNow = false;
/** What hiding the control does to the screen: 'changes' (visible), 'same' (hidden). */
let screen: 'changes' | 'same' = 'changes';
let applies = true;
const cdp: string[] = [];
const scripts: string[] = [];

vi.stubGlobal('chrome', {
  debugger: {
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    attach: async () => {},
    sendCommand: async (_t: unknown, method: string) => {
      cdp.push(method);
      return method === 'Page.captureScreenshot' ? { data: 'x' } : {};
    },
  },
  tabs: { onCreated: { addListener: () => {} } },
  scripting: {
    executeScript: async ({ func, args }: { func: { name: string }; args: unknown[] }) => {
      scripts.push(func.name);
      switch (func.name) {
        case 'locateRef':
          return [{ result: { ok: true, x: 50, y: 50, tag: 'input', kind: 'field', target: { role: 'checkbox', name: 'x', tag: 'input' } } }];
        case 'preparePixelCheck':
          return [{ result: applies ? { applies: true, region: { x: 0, y: 0, width: 40, height: 20 } } : { applies: false } }];
        case 'hidePixelSet':
          hiddenNow = args[0] === true;
          return [{ result: true }];
        case 'readValue':
          return [{ result: { value: 'v', type: 'text', editable: true } }];
        case 'selectOption':
          return [{ result: { ok: true, selected: 'two', value: 'two' } }];
        case 'setFileInput':
          return [{ result: { ok: true } }];
        case 'fillSavedDirect':
          return [{ result: { ok: true } }];
        default:
          return [{ result: true }];
      }
    },
  },
});

vi.mock('../../src/lib/browser/pixel-decode', () => ({
  decodePixels: async () => {
    const data = new Uint8ClampedArray(40 * 20 * 4).fill(255);
    if (!(hiddenNow && screen === 'changes')) for (let y = 4; y < 16; y++) for (let x = 4; x < 36; x++) data.set([0, 0, 0, 255], (y * 40 + x) * 4);
    return { data, width: 40, height: 20, scale: 1 };
  },
}));

const { BrowserController } = await import('../../src/lib/browser/actions');

const pressed = () => cdp.includes('Input.dispatchMouseEvent');
const REFUSED = /is not visible to people on this page/;

beforeEach(() => {
  setLang('en');
  hiddenNow = false;
  screen = 'changes';
  applies = true;
  cdp.length = 0;
  scripts.length = 0;
});

describe('the pixel check before acting', () => {
  it('lets a click on a visible control through', async () => {
    await new BrowserController(1).click(1);
    expect(pressed()).toBe(true);
    // The settling capture first, then the two untouched ones and the changed one.
    expect(cdp.filter((m) => m === 'Page.captureScreenshot')).toHaveLength(4);
  });

  it('finds the point to press again after the check, since its first capture can move the page', async () => {
    await new BrowserController(1).click(1);
    expect(scripts.filter((f) => f === 'locateRef')).toHaveLength(2);
    expect(scripts.lastIndexOf('locateRef')).toBeGreaterThan(scripts.lastIndexOf('endPixelCheck') - 1);
  });

  it('refuses a click on a control that hiding does not change, and presses nothing', async () => {
    screen = 'same';
    await expect(new BrowserController(1).click(1)).rejects.toThrow(REFUSED);
    expect(pressed()).toBe(false);
    expect(scripts).toContain('endPixelCheck');
  });

  it('takes no picture for a button or link', async () => {
    applies = false;
    await new BrowserController(1).click(1);
    expect(pressed()).toBe(true);
    expect(cdp).not.toContain('Page.captureScreenshot');
  });

  it('refuses type, select, setFile and fillSaved before they change anything', async () => {
    screen = 'same';
    const b = new BrowserController(1);
    await expect(b.type(1, 'secret')).rejects.toThrow(REFUSED);
    await expect(b.select(1, 'two')).rejects.toThrow(REFUSED);
    await expect(b.setFile(1, new File(['a'], 'a.txt'))).rejects.toThrow(REFUSED);
    await expect(b.fillSaved(1, 'v', { requirePassword: false, allowedOrigins: [] })).rejects.toThrow(REFUSED);
    expect(pressed()).toBe(false);
    expect(cdp).not.toContain('Input.insertText');
    for (const changed of ['selectOption', 'setFileInput', 'fillSavedDirect', 'setInputValue']) expect(scripts).not.toContain(changed);
  });

  it('falls back to the DOM rule when nothing can be compared', async () => {
    const original = chrome.debugger.sendCommand;
    (chrome.debugger as any).sendCommand = async (_t: unknown, method: string) => {
      if (method === 'Page.captureScreenshot') throw new Error('no capture');
      return {};
    };
    try {
      await new BrowserController(1).click(1);
      expect(scripts).toContain('endPixelCheck');
    } finally {
      (chrome.debugger as any).sendCommand = original;
    }
  });
});
