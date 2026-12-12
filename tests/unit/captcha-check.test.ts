import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { CaptchaProbe } from '../../src/lib/read/captcha';

const tabsUpdate = vi.fn();
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => ({ id, url: 'https://example.com/' }),
    update: tabsUpdate,
  },
  windows: { update: vi.fn() },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

const empty: CaptchaProbe = { url: 'https://example.com/', origin: 'https://example.com', title: 'Shop', frames: [], widgets: [], cfMarkers: [], plain: [] };
const recaptcha: CaptchaProbe = { ...empty, widgets: [{ className: 'g-recaptcha', id: '', hasSitekey: true, size: '', visible: true }] };
const plainKind: CaptchaProbe = { ...empty, plain: [{ token: 'tok-0', name: 'captcha', id: '', label: '', placeholder: '', imageNear: true, visible: true, secretLike: false }] };

function fakeBrowser(probes: CaptchaProbe[]) {
  let i = 0;
  const b = {
    tabId: 4,
    lastTarget: undefined,
    tab: async () => ({ id: 4, url: 'https://example.com/', title: 'Example shop' }),
    describe: async () => undefined,
    secretFieldNear: async () => false,
    submitLabel: async () => '',
    navTarget: async () => '',
    click: vi.fn(async (ref: number) => `Clicked [${ref}]`),
    // The controller adds the id of the document it read.
    captchaProbe: vi.fn(async () => ({ ...probes[Math.min(i++, probes.length - 1)], documentId: 'doc-1' })),
    captchaImage: vi.fn(async () => 'data:image/png;base64,SECRETIMAGE'),
    captchaAnswer: vi.fn(async () => true),
    snapshotText: vi.fn(async () => '<page_snapshot>\nURL: https://example.com/\nfresh page\n</page_snapshot>'),
    screenshot: async () => '',
    settle: async () => {},
  };
  return b;
}

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, captchaPollMs: 1, ...extra });

describe('CAPTCHA after an action', () => {
  it('says nothing when no challenge is shown', async () => {
    const b = fakeBrowser([empty]);
    const r = await executeTool('click', { ref: 1 }, ctxFor(b));
    expect(r.text).not.toMatch(/CAPTCHA/);
  });

  it('in an unattended run, tells the model only the user can solve it and not to try', async () => {
    const b = fakeBrowser([recaptcha]);
    const r = await executeTool('click', { ref: 1 }, ctxFor(b));
    expect(r.text).toMatch(/A CAPTCHA \(reCAPTCHA\) is shown/);
    expect(r.text).toMatch(/Only the user can solve it/);
  });

  it('shows a notice with the tab name, waits until it is gone, and returns the fresh page, without bringing the tab to the front', async () => {
    const b = fakeBrowser([recaptcha, recaptcha, empty]);
    const closed = vi.fn();
    const captchaNotice = vi.fn(() => ({ skipped: new Promise<void>(() => {}), close: closed }));
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice }));
    expect(captchaNotice).toHaveBeenCalledWith(expect.objectContaining({ tabId: 4, tabTitle: 'Example shop', label: 'reCAPTCHA' }));
    expect(closed).toHaveBeenCalled();
    expect(r.text).toMatch(/the user solved it and it is gone/);
    expect(r.text).toMatch(/fresh page/);
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it('says it is still shown after Skip', async () => {
    const b = fakeBrowser([recaptcha]);
    const captchaNotice = vi.fn(() => ({ skipped: Promise.resolve(), close: () => {} }));
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice }));
    expect(r.text).toMatch(/still shown: the user chose Skip/);
  });

  it('stops waiting after the bound an MCP client gets', async () => {
    const b = fakeBrowser([recaptcha]);
    const captchaNotice = vi.fn(() => ({ skipped: new Promise<void>(() => {}), close: () => {} }));
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice, captchaWaitMs: 5 }));
    expect(r.text).toMatch(/still shown after \d+ seconds/);
  });

  it('offers the plain kind its image and a field, keeps both out of the result, and types the answer into the page', async () => {
    const b = fakeBrowser([plainKind, plainKind, empty]);
    let notice: { image?: string; answer?: (t: string) => Promise<boolean> } = {};
    const captchaNotice = vi.fn((n: typeof notice) => {
      notice = n;
      return { skipped: new Promise<void>(() => {}), close: () => {} };
    });
    // An attended run hides the answer for its turn (ToolContext.turnSecrets).
    const pending = executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice, captchaPollMs: 20, turnSecrets: new Set<string>() }));
    await vi.waitFor(() => expect(captchaNotice).toHaveBeenCalled());
    expect(notice.image).toBe('data:image/png;base64,SECRETIMAGE');
    expect(await notice.answer?.('x7k2p')).toBe(true);
    expect(b.captchaAnswer).toHaveBeenCalledWith('tok-0', 'x7k2p', 'doc-1');
    const r = await pending;
    expect(r.text).not.toContain('x7k2p');
    expect(r.text).not.toContain('SECRETIMAGE');
    expect(r.images ?? []).toEqual([]);
  });

  it('offers no image or field for widget kinds', async () => {
    const b = fakeBrowser([recaptcha, empty]);
    const captchaNotice = vi.fn((_n: { image?: string; answer?: unknown }) => ({ skipped: new Promise<void>(() => {}), close: () => {} }));
    await executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice }));
    const n = captchaNotice.mock.calls[0][0];
    expect(n.image).toBeUndefined();
    expect(n.answer).toBeUndefined();
    expect(b.captchaImage).not.toHaveBeenCalled();
  });

  it('a run of steps stops at the CAPTCHA and reports it once', async () => {
    const b = fakeBrowser([recaptcha]);
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }] }, ctxFor(b));
    expect(r.text).toMatch(/stopped after step 1 \(a CAPTCHA appeared\)/);
    expect(r.text.match(/A CAPTCHA \(reCAPTCHA\) is shown/g)).toHaveLength(1);
  });
});
