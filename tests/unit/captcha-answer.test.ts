import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { CaptchaProbe } from '../../src/lib/read/captcha';

// The user's CAPTCHA answer is theirs: it goes into the page and nowhere else. It is masked in what
// the model gets for the rest of the turn, but never kept with the chat's stored secrets.

vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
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
const { sessionActiveSecrets } = await import('../../src/lib/vault/store');

setLang('en');

const ANSWER = 'x7k2p';
const empty: CaptchaProbe = { url: 'https://example.com/', origin: 'https://example.com', title: 'Shop', frames: [], widgets: [], cfMarkers: [], plain: [] };
const plainKind: CaptchaProbe = { ...empty, plain: [{ token: 'tok-0', name: 'captcha', id: '', label: '', placeholder: '', imageNear: true, visible: true, secretLike: false }] };

/** A page whose CAPTCHA goes away once the user's answer is typed into it. */
function fakeBrowser() {
  let answered = false;
  return {
    tabId: 4,
    lastTarget: undefined,
    tab: async () => ({ id: 4, url: 'https://example.com/', title: 'Example shop' }),
    describe: async () => undefined,
    secretFieldNear: async () => false,
    submitLabel: async () => '',
    navTarget: async () => '',
    click: vi.fn(async (ref: number) => `Clicked [${ref}]`),
    captchaProbe: vi.fn(async () => ({ ...(answered ? empty : plainKind), documentId: 'doc-1' })),
    // As the real controller: only the field the probe reported, in the document it read.
    captchaImage: vi.fn(async (token: string, documentId: string | undefined) => (token === 'tok-0' && documentId === 'doc-1' ? 'data:image/png;base64,IMG' : undefined)),
    captchaAnswer: vi.fn(async (token: string, _text: string, documentId: string | undefined) => {
      // Once answered, the field is gone with the challenge.
      const reaches = !answered && token === 'tok-0' && documentId === 'doc-1';
      if (reaches) answered = true;
      return reaches;
    }),
    // The page says back what was typed: the answer must not reach the model through it.
    snapshotText: vi.fn(async () => `<page_snapshot>\nURL: https://example.com/\nYou typed ${ANSWER}\n</page_snapshot>`),
    screenshot: async () => '',
    settle: async () => {},
  };
}

describe('the user’s CAPTCHA answer', () => {
  it('is masked for the rest of the turn, and kept only in the turn’s own list, not with the chat’s secrets', async () => {
    const b = fakeBrowser();
    const activeSecrets = new Set<string>();
    const turnSecrets = new Set<string>();
    let notice: { answer?: (t: string) => Promise<boolean> } = {};
    const captchaNotice = vi.fn((n: typeof notice) => {
      notice = n;
      return { skipped: new Promise<void>(() => {}), close: () => {} };
    });
    const ctx = { browser: b as never, folders: [], vision: false, captchaPollMs: 20, captchaNotice, activeSecrets, turnSecrets };
    const pending = executeTool('click', { ref: 1 }, ctx);
    await vi.waitFor(() => expect(captchaNotice).toHaveBeenCalled());
    expect(await notice.answer?.(ANSWER)).toBe(true);
    const r = await pending;
    expect(r.text).not.toContain(ANSWER);
    expect(activeSecrets.has(ANSWER)).toBe(false);
    expect(sessionActiveSecrets.has(ANSWER)).toBe(false);
    expect(turnSecrets.has(ANSWER)).toBe(true);
    // A later call of the same turn still hides it.
    const later = await executeTool('click', { ref: 2 }, ctx);
    expect(later.text).toContain('You typed');
    expect(later.text).not.toContain(ANSWER);
  });

  it('is not asked for when the run has no list of its own to hide it in', async () => {
    const b = fakeBrowser();
    let notice: { answer?: unknown; image?: string } = {};
    const captchaNotice = vi.fn((n: typeof notice) => {
      notice = n;
      return { skipped: Promise.resolve(), close: () => {} };
    });
    await executeTool('click', { ref: 1 }, { browser: b as never, folders: [], vision: false, captchaPollMs: 1, captchaNotice, activeSecrets: new Set<string>() });
    expect(captchaNotice).toHaveBeenCalled();
    expect(notice.answer).toBeUndefined();
  });
});
