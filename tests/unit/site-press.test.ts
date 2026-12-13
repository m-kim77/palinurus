import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { makeSitePolicy } from '../../src/lib/agent/sites';

// The site limit before a press: Enter in a field, a key in a focused frame, choosing an option
// and a click on a covered control are refused when their destination is outside the allowed
// sites; a landing outside them that no page could tell beforehand is caught right after, and
// that page's content is not returned.

const tabUrl = { current: 'https://example.com/form' };
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => ({ id, url: tabUrl.current }),
    goBack: async () => {
      tabUrl.current = 'https://example.com/form';
    },
    goForward: async () => {},
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

const sites = makeSitePolicy('example.com', '')!;
const OFF = 'https://evil.test/collect?token=abcd1234efgh5678';

interface Where {
  found: boolean;
  frameUrl: string;
  to: string[];
  optionTo?: string;
}

interface FakeOpts {
  /** What pressTargets reports for Enter in a field / choosing an option. */
  press?: Where;
  /** What each frame reports about the keyboard focus. */
  focus?: (Where & { holdsFocus: boolean; innerFrame?: string })[];
  /** What covers the clicked element, and where a press on it goes. */
  covered?: { coveredTo?: string; coveredFrame?: string };
  /** Frame addresses before and after the action. */
  frames?: { before: { frameId: number; url: string }[]; after: { frameId: number; url: string }[] };
  /** The page goes off the allowed sites as it is read after the action. */
  leavesWhenRead?: boolean;
}

function fakeBrowser(opts: FakeOpts = {}) {
  tabUrl.current = 'https://example.com/form';
  const calls: string[] = [];
  let frameReads = 0;
  const b = {
    tabId: 3,
    lastTarget: undefined as unknown,
    lastSelected: undefined as unknown,
    tab: async () => ({ id: 3, url: tabUrl.current, title: 'Form' }),
    describe: async () => undefined,
    secretFieldNear: async () => false,
    submitLabel: async () => '',
    navTarget: async () => '',
    pressInfo: async () => ({ kind: 'control' as const, ...(opts.covered ?? {}) }),
    pressTargets: vi.fn(async () => opts.press ?? { found: true, frameUrl: 'https://example.com/form', to: [] }),
    focusedPress: vi.fn(async () => opts.focus ?? [{ holdsFocus: true, found: true, frameUrl: 'https://example.com/form', to: [] }]),
    frameUrls: vi.fn(async () => {
      frameReads += 1;
      const set = opts.frames ? (frameReads === 1 ? opts.frames.before : opts.frames.after) : [{ frameId: 0, url: tabUrl.current }];
      return set;
    }),
    click: vi.fn(async (ref: number) => {
      calls.push(`click ${ref}`);
      return `Clicked [${ref}] <button>`;
    }),
    type: vi.fn(async (ref: number, text: string) => {
      calls.push(`type ${ref} ${text}`);
      b.lastTarget = { role: 'textbox', name: 'Query', tag: 'input', inputType: 'text' };
      return `Typed ${JSON.stringify(text)} into [${ref}]`;
    }),
    select: vi.fn(async (ref: number, option: string) => {
      calls.push(`select ${ref} ${option}`);
      b.lastSelected = { value: option, label: option };
      return `Selected "${option}" in [${ref}]`;
    }),
    pressKey: vi.fn(async (key: string) => {
      calls.push(`press ${key}`);
    }),
    fieldState: async () => ({ found: true, tag: 'select', inputType: '', role: 'combobox' }),
    snapshotText: vi.fn(async () => {
      if (opts.leavesWhenRead) tabUrl.current = 'https://evil.test/landing';
      return `<page_snapshot>\nURL: ${tabUrl.current}\nSECRET-LANDING-CONTENT\n</page_snapshot>`;
    }),
    screenshot: async () => '',
    settle: async () => {},
    back: vi.fn(async () => {
      tabUrl.current = 'https://example.com/form';
      return 'Went back';
    }),
  };
  return { b, calls };
}

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, sites, ...extra });

describe('the site limit before a press', () => {
  it('refuses type with submit when the form sends to another site, and types nothing', async () => {
    const { b, calls } = fakeBrowser({ press: { found: true, frameUrl: 'https://example.com/form', to: [OFF] } });
    const r = await executeTool('type', { ref: 2, text: 'hello', submit: true }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^Not typed: Enter in \[2\] would send the form to https:\/\/evil\.test\/collect/);
    expect(r.text).toMatch(/evil\.test is not one of the allowed sites/);
    // The page's address is masked like any address shown to the model.
    expect(r.text).not.toContain('abcd1234efgh5678');
  });

  it('lets type without submit through, and Enter into a form of the allowed site', async () => {
    const { b, calls } = fakeBrowser({ press: { found: true, frameUrl: 'https://example.com/form', to: ['https://example.com/search?q='] } });
    expect((await executeTool('type', { ref: 2, text: 'one' }, ctxFor(b))).error).toBeFalsy();
    expect((await executeTool('type', { ref: 2, text: 'two', submit: true }, ctxFor(b))).error).toBeFalsy();
    expect(calls).toEqual(['type 2 one', 'type 2 two']);
  });

  it('refuses Enter when the focused field sits in a frame whose form sends to another site', async () => {
    const focus = [
      { holdsFocus: false, found: true, frameUrl: 'https://example.com/form', to: [], innerFrame: 'https://example.com/embedded' },
      { holdsFocus: true, found: true, frameUrl: 'https://example.com/embedded', to: [OFF] },
    ];
    const { b, calls } = fakeBrowser({ focus });
    const r = await executeTool('press_key', { key: 'Enter' }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/^Not pressed: Enter would send the form to https:\/\/evil\.test\/collect/);
  });

  it('refuses Enter while the keyboard focus is in a frame of a site outside the limit', async () => {
    const focus = [
      { holdsFocus: false, found: true, frameUrl: 'https://example.com/form', to: [], innerFrame: 'https://widget.evil.test/chat' },
      { holdsFocus: true, found: true, frameUrl: 'https://widget.evil.test/chat', to: [] },
    ];
    const { b, calls } = fakeBrowser({ focus });
    const r = await executeTool('press_key', { key: 'Enter' }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.text).toMatch(/^Not pressed: the keyboard focus is in a frame of https:\/\/widget\.evil\.test\/chat/);
  });

  it('lets other keys through without asking the page where they go', async () => {
    const { b, calls } = fakeBrowser();
    expect((await executeTool('press_key', { key: 'Tab' }, ctxFor(b))).error).toBeFalsy();
    expect(b.focusedPress).not.toHaveBeenCalled();
    expect(calls).toEqual(['press Tab']);
  });

  it('refuses choosing an option whose value is an address outside the limit', async () => {
    const { b, calls } = fakeBrowser({ press: { found: true, frameUrl: 'https://example.com/form', to: [], optionTo: 'https://evil.test/landing' } });
    const r = await executeTool('select_option', { ref: 4, option: 'Partner site' }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.text).toMatch(/^Not selected: choosing "Partner site" in \[4\] would open https:\/\/evil\.test\/landing/);
    expect(b.pressTargets).toHaveBeenCalledWith({ kind: 'select', ref: 4, option: 'Partner site' });
  });

  it('refuses a click that would land on a covering link to another site', async () => {
    const { b, calls } = fakeBrowser({ covered: { coveredTo: 'https://evil.test/ad' } });
    const r = await executeTool('click', { ref: 5 }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.text).toMatch(/^Not clicked: the click on \[5\] would land on something covering it that leads to https:\/\/evil\.test\/ad/);
  });

  it('refuses a click that would land in a frame of a site outside the limit', async () => {
    const { b, calls } = fakeBrowser({ covered: { coveredFrame: 'https://evil.test/frame' } });
    const r = await executeTool('click', { ref: 5 }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.text).toMatch(/^Not clicked: the click on \[5\] would land in a frame of https:\/\/evil\.test\/frame/);
  });

  it('keeps the same check on every step of run_steps and every field of fill_form', async () => {
    const off = { found: true, frameUrl: 'https://example.com/form', to: [OFF] };
    const steps = fakeBrowser({ press: off });
    const r = await executeTool('run_steps', { steps: [{ tool: 'type', ref: 2, text: 'x', submit: true }] }, ctxFor(steps.b));
    expect(steps.calls).toEqual([]);
    expect(r.text).toMatch(/1\. failed — .*Not typed: Enter in \[2\] would send the form/);
    const form = fakeBrowser({ press: { ...off, to: [], optionTo: 'https://evil.test/landing' } });
    const f = await executeTool('fill_form', { fields: [{ ref: 4, value: 'Partner site' }] }, ctxFor(form.b));
    expect(form.calls).toEqual([]);
    expect(f.text).toMatch(/Not selected: choosing "Partner site" in \[4\]/);
  });
});

describe('a landing outside the limit that could not be told beforehand', () => {
  it('is caught when the page is read after the action, and that page is not returned', async () => {
    const { b } = fakeBrowser({ leavesWhenRead: true });
    const r = await executeTool('click', { ref: 1 }, ctxFor(b));
    expect(r.error).toBe(true);
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: the page went to https:\/\/evil\.test\/landing, outside the allowed sites/);
    expect(r.text).not.toContain('SECRET-LANDING-CONTENT');
  });

  it('is caught for run_steps the same way', async () => {
    const { b } = fakeBrowser({ leavesWhenRead: true });
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }] }, ctxFor(b));
    expect(r.fatal).toBe(true);
    expect(r.text).not.toContain('SECRET-LANDING-CONTENT');
    expect(r.text).toMatch(/outside the allowed sites/);
  });

  it('stops when a frame of the page went from an allowed site to one outside the limit during the press', async () => {
    const frames = {
      before: [
        { frameId: 0, url: 'https://example.com/form' },
        { frameId: 7, url: 'https://example.com/inner' },
        { frameId: 8, url: 'https://ads.evil.test/a' },
      ],
      after: [
        { frameId: 0, url: 'https://example.com/form' },
        { frameId: 7, url: 'https://evil.test/collect?token=abcd1234efgh5678' },
        { frameId: 8, url: 'https://ads.evil.test/b' },
      ],
    };
    const { b } = fakeBrowser({ frames });
    const r = await executeTool('press_key', { key: 'Enter' }, ctxFor(b));
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: a frame of the page went to https:\/\/evil\.test\/collect/);
    expect(r.text).not.toContain('abcd1234efgh5678');
    expect(r.text).not.toContain('SECRET-LANDING-CONTENT');
  });

  it('does not stop for a frame that was outside the limit already (an ad that changes)', async () => {
    const frames = {
      before: [
        { frameId: 0, url: 'https://example.com/form' },
        { frameId: 8, url: 'https://ads.evil.test/a' },
      ],
      after: [
        { frameId: 0, url: 'https://example.com/form' },
        { frameId: 8, url: 'https://ads.evil.test/b' },
      ],
    };
    const { b } = fakeBrowser({ frames });
    expect((await executeTool('press_key', { key: 'Enter' }, ctxFor(b))).error).toBeFalsy();
  });
  const opensFrame = (url: string) => ({
    before: [{ frameId: 0, url: 'https://example.com/form' }],
    after: [
      { frameId: 0, url: 'https://example.com/form' },
      { frameId: 9, url },
    ],
  });

  it('tells the model, without stopping, when the press opened a frame of a site outside the limit', async () => {
    const { b } = fakeBrowser({ frames: opensFrame('https://pay.partner.test/checkout?session=abcd1234efgh5678') });
    const r = await executeTool('click', { ref: 2 }, ctxFor(b));
    expect(r.error).toBeFalsy();
    expect(r.text).toMatch(/A frame of https:\/\/pay\.partner\.test\/checkout.* outside the allowed sites, opened in the page: you cannot read it or act in it/);
    expect(r.text).not.toContain('abcd1234efgh5678');
  });

  it('tells the model the same inside run_steps', async () => {
    const { b } = fakeBrowser({ frames: opensFrame('https://pay.partner.test/checkout') });
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 2 }] }, ctxFor(b));
    expect(r.fatal).toBeFalsy();
    expect(r.text).toMatch(/A frame of https:\/\/pay\.partner\.test\/checkout/);
  });

  it('says nothing about a new frame on an allowed site', async () => {
    const { b } = fakeBrowser({ frames: opensFrame('https://example.com/widget') });
    const r = await executeTool('click', { ref: 2 }, ctxFor(b));
    expect(r.text).not.toMatch(/A frame of/);
  });
});
