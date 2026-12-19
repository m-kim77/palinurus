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
const { ANSWER_WAIT_MS } = await import('../../src/sidepanel/bridge-ask');

setLang('en');

const empty: CaptchaProbe = { url: 'https://example.com/', origin: 'https://example.com', title: 'Shop', frames: [], widgets: [], cfMarkers: [], plain: [] };
const recaptcha: CaptchaProbe = { ...empty, widgets: [{ className: 'g-recaptcha', id: '', hasSitekey: true, size: '', visible: true }] };
const plainKind: CaptchaProbe = { ...empty, plain: [{ token: 'tok-0', name: 'captcha', id: '', label: '', placeholder: '', imageNear: true, visible: true, secretLike: false }] };

/** `docs`: the document each probe reads (the last one repeats); the page moves on to the next as it is probed. */
function fakeBrowser(probes: CaptchaProbe[], docs: string[] = ['doc-1']) {
  let i = 0;
  let current = docs[0];
  // As the real controller: the image and the answer reach only a field a probe reported, in the document now shown.
  const reaches = (token: string, documentId: string | undefined) => documentId === current && probes.some((p) => p.plain.some((f) => f.token === token));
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
    captchaProbe: vi.fn(async () => {
      const n = i++;
      current = docs[Math.min(n, docs.length - 1)];
      return { ...probes[Math.min(n, probes.length - 1)], documentId: current };
    }),
    captchaImage: vi.fn(async (token: string, documentId: string | undefined) => (reaches(token, documentId) ? 'data:image/png;base64,SECRETIMAGE' : undefined)),
    captchaAnswer: vi.fn(async (token: string, _text: string, documentId: string | undefined) => reaches(token, documentId)),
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

  it('ends the wait when an external solver fills the widget response, though the checkbox frame stays visible, and tells the model it is gone', async () => {
    const solvedByExtension: CaptchaProbe = {
      ...empty,
      frames: [
        { src: 'https://www.google.com/recaptcha/api2/anchor?k=abc&size=normal', visible: true },
        { src: 'https://www.google.com/recaptcha/api2/bframe?k=abc', visible: false },
      ],
      widgets: [{ className: 'g-recaptcha', id: '', hasSitekey: true, size: '', visible: true, solved: true }],
    };
    const b = fakeBrowser([recaptcha, recaptcha, solvedByExtension]);
    const closed = vi.fn();
    const captchaNotice = vi.fn(() => ({ skipped: new Promise<void>(() => {}), close: closed }));
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice }));
    expect(b.captchaProbe.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(closed).toHaveBeenCalled();
    expect(r.text).toMatch(/A CAPTCHA \(reCAPTCHA\) was shown; the user solved it and it is gone/);
    expect(r.text).toMatch(/fresh page/);
    expect(r.text).not.toMatch(/still shown/);
  });

  it('says it is still shown after Skip', async () => {
    const b = fakeBrowser([recaptcha]);
    const captchaNotice = vi.fn(() => ({ skipped: Promise.resolve(), close: () => {} }));
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice }));
    expect(r.text).toMatch(/still shown: the user chose Skip/);
  });

  it('stops waiting after the bound an MCP client gets, and not before', async () => {
    vi.useFakeTimers();
    try {
      const b = fakeBrowser([recaptcha]);
      const close = vi.fn();
      const captchaNotice = vi.fn(() => ({ skipped: new Promise<void>(() => {}), close }));
      let settled = false;
      const pending = executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice, captchaPollMs: 1000, captchaWaitMs: ANSWER_WAIT_MS })).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS - 2000);
      // Still waiting for the user, still polling the page, the notice still up.
      expect(settled).toBe(false);
      expect(close).not.toHaveBeenCalled();
      expect(b.captchaProbe.mock.calls.length).toBeGreaterThan(ANSWER_WAIT_MS / 1000 / 2);
      await vi.advanceTimersByTimeAsync(4000);
      expect(settled).toBe(true);
      const r = await pending;
      expect(r.text).toMatch(new RegExp(`still shown after ${ANSWER_WAIT_MS / 1000} seconds of waiting for the user`));
      expect(r.text).toMatch(/Only the user can solve it/);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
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

  it('types the answer into the document the challenge was found in only: once the page has moved on, it lands nowhere', async () => {
    // The challenge is found in doc-1; the next probe already reads doc-2 (the page reloaded with a new one).
    const b = fakeBrowser([plainKind], ['doc-1', 'doc-2']);
    let notice: { answer?: (t: string) => Promise<boolean> } = {};
    const captchaNotice = vi.fn((n: typeof notice) => {
      notice = n;
      return { skipped: new Promise<void>(() => {}), close: () => {} };
    });
    const pending = executeTool('click', { ref: 1 }, ctxFor(b, { captchaNotice, captchaPollMs: 5, captchaWaitMs: 200, turnSecrets: new Set<string>() }));
    await vi.waitFor(() => expect(b.captchaProbe.mock.calls.length).toBeGreaterThan(1));
    expect(await notice.answer?.('x7k2p')).toBe(false);
    expect(b.captchaAnswer).toHaveBeenCalledWith('tok-0', 'x7k2p', 'doc-1');
    expect((await pending).text).not.toContain('x7k2p');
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
