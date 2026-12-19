import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

type Handler = (source: { tabId?: number }, method: string, params: unknown) => void;
const handlers: Handler[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: (h: Handler) => handlers.push(h) }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => ({ id, url: 'https://example.com/' }),
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');
const { networkLog } = await import('../../src/lib/browser/network');
const { consoleLog } = await import('../../src/lib/browser/console');

setLang('en');

const emit = (tabId: number, method: string, params: unknown) => handlers.forEach((h) => h({ tabId }, method, params));
const request = (tabId: number, requestId: string, url: string) => emit(tabId, 'Network.requestWillBeSent', { requestId, type: 'Fetch', request: { method: 'POST', url, headers: {} } });
const jsError = (tabId: number, text: string) => emit(tabId, 'Runtime.consoleAPICalled', { type: 'error', args: [{ type: 'string', value: text }] });

/** A browser on one tab whose click stays open until the test lets it go, as a slow page does. */
function slowBrowser(tabId: number) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const b = {
    tabId,
    lastTarget: undefined as unknown,
    tab: async () => ({ id: tabId, url: 'https://example.com/form', title: 'Form' }),
    secretFieldNear: async () => false,
    describe: async () => ({ role: 'button', name: 'Go', tag: 'button' }),
    submitLabel: async () => '',
    navTarget: async () => '',
    click: async (ref: number) => {
      b.lastTarget = { role: 'button', name: 'Go', tag: 'button' };
      await gate;
      return `Clicked [${ref}] <button>`;
    },
    fieldState: async () => ({ found: true, tag: 'button', inputType: '', role: 'button' }),
    documentMark: async () => 'doc',
    captchaProbe: async () => ({ url: 'https://example.com/form', title: 'Form', frames: [], widgets: [], cfMarkers: [], plain: [] }),
    snapshotText: async () => '<page_snapshot>\nURL: https://example.com/form\n</page_snapshot>',
    screenshot: async () => '',
    settle: async () => {},
  };
  return { b, release };
}
const ctxFor = (b: unknown) => ({ browser: b as never, folders: [], vision: false });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('two lanes acting at once', () => {
  it('give each call only the requests and JavaScript errors of its own action', async () => {
    const a = slowBrowser(101);
    const b = slowBrowser(102);
    // Lane A's call starts first and lane B's while A's is still open: the second start must not take over the first's attribution.
    const callA = executeTool('click', { ref: 1 }, ctxFor(a.b));
    await tick();
    const callB = executeTool('click', { ref: 1 }, ctxFor(b.b));
    await tick();
    request(101, 'a1', 'http://shop.test/api/search');
    jsError(101, 'search failed');
    request(102, 'b1', 'http://shop.test/api/next');
    jsError(102, 'next failed');
    // A finishes while B is still running; then B's page keeps talking.
    a.release();
    const outA = await callA;
    request(102, 'b2', 'http://shop.test/api/next-more');
    b.release();
    const outB = await callB;

    expect(outA.text).toContain('/api/search');
    expect(outA.text).toContain('search failed');
    expect(outA.text).not.toContain('/api/next');
    expect(outA.text).not.toContain('next failed');
    expect(outB.text).toContain('/api/next');
    expect(outB.text).toContain('/api/next-more');
    expect(outB.text).toContain('next failed');
    expect(outB.text).not.toContain('/api/search');
    expect(outB.text).not.toContain('search failed');
  });

  it('label console entries with the action of their own tab, and stop labelling when it ends', async () => {
    const a = slowBrowser(111);
    const b = slowBrowser(112);
    const callA = executeTool('click', { ref: 1 }, ctxFor(a.b));
    await tick();
    const callB = executeTool('click', { ref: 2 }, ctxFor(b.b));
    await tick();
    jsError(111, 'from a');
    jsError(112, 'from b');
    a.release();
    await callA;
    jsError(111, 'a after its action');
    b.release();
    await callB;
    const label = (text: string) => consoleLog.entries.find((e) => e.text.includes(text))?.actionLabel;
    expect(label('from a')).toContain('[1]');
    expect(label('from b')).toContain('[2]');
    expect(label('a after its action')).toBeUndefined();
    expect(networkLog.actions.length).toBeGreaterThanOrEqual(2);
  });
});
