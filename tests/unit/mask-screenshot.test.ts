import { describe, expect, it, vi } from 'vitest';

const captured: string[] = [];
let scriptingWorks = true;
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, attach: async () => {}, sendCommand: async (_t: unknown, method: string) => (captured.push(method), { data: 'AAAA' }), getTargets: async () => [] },
  scripting: {
    executeScript: async ({ func }: { func: { name: string } }) => {
      if (!scriptingWorks) throw new Error('Cannot access contents of the page');
      // The CAPTCHA probe that runs before every picture: none shown.
      if (func.name === 'captchaProbe') return [{ frameId: 0, result: { url: 'https://shop.test/', title: '', frames: [], widgets: [], cfMarkers: [], plain: [] } }];
      return [{ frameId: 0, result: 0 }];
    },
  },
  tabs: { get: async () => ({ id: 3, url: 'https://shop.test/' }), onCreated: { addListener: () => {} }, onRemoved: { addListener: () => {} }, onUpdated: { addListener: () => {} } },
  runtime: { id: 'ext', lastError: undefined },
});
const { debuggerManager } = await import('../../src/lib/browser/debugger');
vi.spyOn(debuggerManager, 'send').mockImplementation(async (_tab: number, method: string) => (captured.push(method), { data: 'AAAA' }) as never);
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
});
