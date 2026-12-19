import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { makeSitePolicy } from '../../src/lib/agent/sites';

const removed: number[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    goForward: async () => {},
    get: async (id: number) => ({ id, url: 'https://example.com/' }),
    remove: async (id: number) => {
      removed.push(id);
    },
  },
  scripting: { executeScript: async () => [{ result: undefined }] },
});
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

const POLICY = makeSitePolicy('example.com\n*.example.com', '')!;

interface FakeOpts {
  url?: string;
  /** Element names by ref, as describe() reports them. */
  names?: Record<number, string>;
  /** Element hints (test id, id) by ref, as describe() reports them. */
  hints?: Record<number, string>;
  /** secretFieldNear(ref): a password or payment field is part of what would be submitted. */
  secret?: boolean;
  /** submitLabel(ref, focusedOnly): what the form submit / focused control would press. */
  formLabel?: string;
  focusedLabel?: string;
  /** pressInfo(ref): what the press would land on. */
  press?: Record<number, { kind: 'field' | 'control' | 'other'; coveredLabel?: string }>;
}

/** A tab with a few elements; records every action that reaches the page. */
function fakeBrowser(opts: FakeOpts = {}) {
  const calls: string[] = [];
  let url = opts.url ?? 'https://example.com/';
  const b = {
    tabId: 7,
    lastTarget: undefined,
    lastDropTarget: undefined,
    tab: async () => ({ id: 7, url, title: 'Example' }),
    secretFieldNear: async () => opts.secret ?? false,
    click: vi.fn(async (ref: number) => {
      calls.push(`click ${ref}`);
      return `Clicked [${ref}]`;
    }),
    snapshotText: async () => `<page_snapshot>${url}</page_snapshot>`,
    screenshot: async () => '',
    settle: async () => {},
    navTarget: async () => '',
    pressInfo: async (ref: number) => opts.press?.[ref] ?? { kind: 'field' },
    type: vi.fn(async (ref: number) => {
      calls.push(`type ${ref}`);
      return `Typed into [${ref}]`;
    }),
    select: vi.fn(async (ref: number, option: string) => {
      calls.push(`select ${ref} ${option}`);
      return `Selected "${option}" in [${ref}]`;
    }),
    describe: async (ref: number) => (opts.names?.[ref] != null ? { role: 'button', name: opts.names[ref], tag: 'button', hint: opts.hints?.[ref] } : undefined),
    submitLabel: async (_ref: number, focusedOnly?: boolean) => (focusedOnly ? (opts.focusedLabel ?? '') : (opts.formLabel ?? '')),
    drag: vi.fn(async (from: number) => {
      calls.push(`drag ${from}`);
      return `Dragged [${from}]`;
    }),
    pressKey: vi.fn(async (key: string) => {
      calls.push(`press ${key}`);
    }),
    setFile: vi.fn(async () => 'Chose file'),
    evaluateJs: vi.fn(async (expr: string) => {
      calls.push(`eval ${expr}`);
      if (expr.includes('location')) url = 'https://evil.example/landing';
      if (expr.includes('throw')) throw new Error('Boom');
      return '1';
    }),
    back: vi.fn(async () => {
      calls.push('back');
      url = 'https://example.com/';
      return 'Went back';
    }),
    setUrl: (u: string) => {
      url = u;
    },
  };
  return { b, calls };
}

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, ...extra });

beforeEach(() => {
  removed.length = 0;
});

describe('drag asks before touching a risky control (H2)', () => {
  it('asks about a risky drag source, even with dx/dy only, and does nothing when declined', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Delete account', 2: 'Trash' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('drag', { from_ref: 1, dx: 0, dy: 0 }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Delete account', 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('still asks about a risky destination', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Card A', 2: 'Delete forever' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('drag', { from_ref: 1, to_ref: 2 }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Delete forever', 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('does not ask for an everyday drag', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Card A', 2: 'Done' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('drag', { from_ref: 1, to_ref: 2 }, ctxFor(b, { confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(r.error).toBeUndefined();
    expect(calls).toEqual(['drag 1']);
  });
});

describe('press_key Space asks before activating a focused risky control (H3)', () => {
  it('asks about the focused button and does nothing when declined', async () => {
    const { b, calls } = fakeBrowser({ focusedLabel: 'Delete account' });
    const confirm = vi.fn(async () => false);
    for (const key of ['Space', ' ', 'Shift+Space']) {
      confirm.mockClear();
      const r = await executeTool('press_key', { key }, ctxFor(b, { confirm }));
      expect(confirm, key).toHaveBeenCalledWith('Delete account (Space)', 'click', 'https://example.com', expect.anything());
      expect(r.declined, key).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('types a space in a text field without asking, even when the form would pay on submit', async () => {
    const { b, calls } = fakeBrowser({ formLabel: 'Pay now', focusedLabel: '' });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('press_key', { key: 'Space' }, ctxFor(b, { confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(r.error).toBeUndefined();
    expect(calls).toEqual(['press Space']);
  });

  it('gates a press_key without a key, which presses Enter', async () => {
    const { b, calls } = fakeBrowser({ formLabel: 'Pay now', focusedLabel: '' });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('press_key', {}, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Pay now (Enter)', 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('uploads are always asked about in a chat or over MCP (U1)', () => {
  it('asks through confirmUpload when risky-click confirmation is off', async () => {
    const { b } = fakeBrowser();
    const confirmUpload = vi.fn(async () => false);
    const r = await executeTool('upload_file', { ref: 3, path: 'Docs/cv.pdf' }, ctxFor(b, { confirmUpload }));
    expect(confirmUpload).toHaveBeenCalledWith('Docs/cv.pdf → example.com', 'https://example.com', expect.objectContaining({ url: 'https://example.com/', tabId: 7 }));
    expect(r.declined).toBe(true);
    expect(b.setFile).not.toHaveBeenCalled();
  });

  it('prefers confirmUpload over the risky-click confirmer for uploads only', async () => {
    const { b } = fakeBrowser({ names: { 1: 'Delete account' } });
    const confirm = vi.fn(async () => true);
    const confirmUpload = vi.fn(async () => false);
    const r = await executeTool('upload_file', { ref: 3, path: 'a.txt' }, ctxFor(b, { confirm, confirmUpload }));
    expect(confirmUpload).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(r.declined).toBe(true);
  });
});

describe('evaluate_js stays inside the site limit (S5a)', () => {
  const evalCtx = (b: unknown) => ctxFor(b, { sites: POLICY, toolGroups: { dev: true }, confirmEval: async () => true });

  it('stops the run and goes back when an approved expression navigates off the allowed sites', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('evaluate_js', { expression: 'location.href = "https://evil.example/landing"' }, evalCtx(b));
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: the page went to https:\/\/evil\.example\/landing, outside the allowed sites .* and went back/);
    expect(calls).toEqual(['eval location.href = "https://evil.example/landing"', 'back']);
  });

  it('also checks when the expression throws after navigating', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('evaluate_js', { expression: 'location.href = "x"; throw 1' }, evalCtx(b));
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: the page went to https:\/\/evil\.example\/landing/);
    expect(calls.at(-1)).toBe('back');
  });

  it('returns the result as before when the page stays on the sites', async () => {
    const { b } = fakeBrowser();
    const r = await executeTool('evaluate_js', { expression: '1' }, evalCtx(b));
    expect(r).toMatchObject({ text: 'Result:\n1' });
    expect(r.fatal).toBeUndefined();
    const err = await executeTool('evaluate_js', { expression: 'throw 1' }, evalCtx(b));
    expect(err).toMatchObject({ text: 'Error: Boom', error: true, fatal: false });
  });
});

describe('evaluate_js with "always allow running JavaScript" on', () => {
  it('runs without asking and says the user\'s setting allowed it', async () => {
    const { b } = fakeBrowser();
    const confirmEval = vi.fn(async () => false);
    const r = await executeTool('evaluate_js', { expression: '1' }, ctxFor(b, { toolGroups: { dev: true }, confirmEval, evalAlwaysAllowed: true }));
    expect(confirmEval).not.toHaveBeenCalled();
    expect(r.text).toBe("Auto-allowed without asking the user (the user's setting: always allow running JavaScript).\nResult:\n1");
  });

  it('still refuses an unattended run that has no one to ask', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('evaluate_js', { expression: '1' }, ctxFor(b, { toolGroups: { dev: true }, evalAlwaysAllowed: true }));
    expect(r.error).toBe(true);
    expect(calls).toEqual([]);
  });

  it('asks as before when the setting is off', async () => {
    const { b } = fakeBrowser();
    const confirmEval = vi.fn(async () => true);
    await executeTool('evaluate_js', { expression: '1' }, ctxFor(b, { toolGroups: { dev: true }, confirmEval }));
    expect(confirmEval).toHaveBeenCalledTimes(1);
  });
});

describe('open_tab stays inside the site limit after redirects (T1)', () => {
  it('closes a new tab that redirected off the allowed sites and returns to the previous tab', async () => {
    const first = fakeBrowser();
    const opened = fakeBrowser();
    const browsers = new Map<number, unknown>([[1, first.b]]);
    const scope = {
      current: 1,
      ids: [1],
      has(id: number) {
        return this.ids.includes(id);
      },
      alias: (id: number) => `T${id}`,
      browser(id?: number) {
        return browsers.get(id ?? this.current);
      },
      switchTo(id: number) {
        this.current = id;
      },
      open: vi.fn(async function (this: any) {
        browsers.set(5, opened.b);
        opened.b.setUrl('https://evil.example/landing');
        this.ids.push(5);
        this.current = 5;
        return 5;
      }),
      close: vi.fn(async function (this: any, id: number) {
        this.ids = this.ids.filter((x: number) => x !== id);
        if (this.current === id) this.current = this.ids[0];
      }),
      all(this: any) {
        return [...this.ids];
      },
    };
    const ctx = ctxFor(first.b, { sites: POLICY, tabs: scope });
    const r = await executeTool('open_tab', { url: 'https://example.com/go' }, ctx);
    expect(r.fatal).toBe(true);
    expect(r.text).toMatch(/^Stopped: the new tab went to https:\/\/evil\.example\/landing, outside the allowed sites .*was closed/);
    expect(scope.close).toHaveBeenCalledWith(5);
    expect(scope.current).toBe(1);
    expect(ctx.browser).toBe(first.b);
  });
});

describe('an unattended run treats a risky address like a risky button (autopilot)', () => {
  it('asks before navigate opens an address that reads like deleting, and opens nothing when refused', async () => {
    const { b } = fakeBrowser();
    const navigate = vi.fn(async (u: string) => `Navigated to ${u}`);
    const confirm = vi.fn(async () => false);
    const r = await executeTool('navigate', { url: 'https://example.com/account/delete?confirm=1' }, ctxFor({ ...b, navigate }, { confirm, unattended: true, sites: POLICY }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('/account/delete'), 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('asks before a click on a plain-looking link that leads to such an address', async () => {
    const { b } = fakeBrowser({ names: { 1: 'Continue' } });
    const click = vi.fn(async () => 'Clicked');
    const confirm = vi.fn(async () => false);
    const r = await executeTool('click', { ref: 1 }, ctxFor({ ...b, click, navTarget: async () => 'https://example.com/logout' }, { confirm, unattended: true }));
    expect(r.declined).toBe(true);
    expect(click).not.toHaveBeenCalled();
  });

  it('does not ask in a chat, where the user is there to see the page', async () => {
    const { b } = fakeBrowser();
    const navigate = vi.fn(async (u: string) => `Navigated to ${u}`);
    const confirm = vi.fn(async () => false);
    await executeTool('navigate', { url: 'https://example.com/account/delete' }, ctxFor({ ...b, navigate }, { confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalled();
  });

  it('refuses saved logins and identity profiles', async () => {
    const { b } = fakeBrowser();
    for (const name of ['fill_saved', 'fill_identity']) {
      const r = await executeTool(name, { key: 'k', ref: 1 }, ctxFor(b, { unattended: true }));
      expect(r.error, name).toBe(true);
      expect(r.text, name).toMatch(/unattended/);
    }
  });
});

describe('the confirmer is told what auto-allow needs, and its note reaches the tool result', () => {
  it('passes the page, the tab and whether a password or payment field is involved', async () => {
    const { b } = fakeBrowser({ names: { 1: 'Send' }, url: 'https://example.com/write?draft=1' });
    const confirm = vi.fn(async () => true);
    await executeTool('click', { ref: 1 }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Send', 'click', 'https://example.com', { url: 'https://example.com/write?draft=1', tabId: 7, tabTitle: 'Example', sensitive: false, context: '' });
  });

  it('passes on the test id or the form text that made a plain-looking button risky', async () => {
    const seen = async (name: string, args: object, opts: FakeOpts) => {
      const { b } = fakeBrowser(opts);
      const confirm = vi.fn(async () => false);
      await executeTool(name, args as never, ctxFor(b, { confirm }));
      return confirm.mock.calls[0] as unknown as [string, string, string, { context: string }];
    };
    const click = await seen('click', { ref: 1 }, { names: { 1: 'Confirm' }, hints: { 1: 'confirm-delete' } });
    expect(click[0]).toBe('Confirm');
    expect(click[3].context).toBe('confirm-delete');
    const enter = await seen('press_key', { key: 'Enter' }, { formLabel: 'Submit · order-form · /cart/checkout' });
    expect(enter[0]).toBe('Submit (Enter)');
    expect(enter[3].context).toBe('Submit · order-form · /cart/checkout');
  });

  it('marks a press as sensitive when such a field is near, and every drag and saved-login submit', async () => {
    const seen = async (name: string, args: object, opts: FakeOpts) => {
      const { b } = fakeBrowser(opts);
      const confirm = vi.fn(async () => false);
      await executeTool(name, args as never, ctxFor(b, { confirm }));
      return (confirm.mock.calls[0] as unknown[] | undefined)?.[3];
    };
    expect(await seen('click', { ref: 1 }, { names: { 1: 'Send' }, secret: true })).toMatchObject({ sensitive: true });
    expect(await seen('press_key', { key: 'Enter' }, { formLabel: 'Send', secret: true })).toMatchObject({ sensitive: true });
    expect(await seen('press_key', { key: 'Enter' }, { formLabel: 'Send' })).toMatchObject({ sensitive: false });
    expect(await seen('drag', { from_ref: 1, dx: 0, dy: 0 }, { names: { 1: 'Delete' } })).toMatchObject({ sensitive: true });
  });

  it('adds the note of an allowed action to its result', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Send' } });
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { confirm: async () => ({ ok: true, note: 'Auto-allowed without asking the user (rule: example.com · publish/send · until 18:30).' }) }));
    expect(calls).toEqual(['click 1']);
    expect(r.error).toBeUndefined();
    expect(r.text).toContain('Auto-allowed without asking the user (rule: example.com');
  });

  it('does nothing when the answer is a no with a note', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Pay now' } });
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { confirm: async () => ({ ok: false, note: 'Payments and purchases are never auto-allowed.' }) }));
    expect(calls).toEqual([]);
    expect(r.declined).toBe(true);
    expect(r.text).toContain('never auto-allowed');
  });

  it('does not run JavaScript on a no with a note either', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('evaluate_js', { expression: '1+1' }, ctxFor(b, { toolGroups: { dev: true }, confirm: async () => ({ ok: false }) }));
    expect(calls).toEqual([]);
    expect(r.declined).toBe(true);
  });
});

describe('a press that lands on something else than a text field (A1, A2, A3)', () => {
  it('asks before type clicks a risky control that is not a field, and does nothing when declined', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Delete project' }, press: { 1: { kind: 'other' } } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('type', { ref: 1, text: 'x' }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith('Delete project', 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('asks before a click that would land on a risky element covering the target', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Next' }, press: { 1: { kind: 'control', coveredLabel: 'Delete everything' } } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('click', { ref: 1 }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Delete everything'), 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('asks before typing into a field a risky element covers', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Name' }, press: { 1: { kind: 'field', coveredLabel: 'Pay now' } } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('type', { ref: 1, text: 'x' }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalled();
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('asks before choosing a risky option', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Bulk action' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('select_option', { ref: 1, option: 'Delete selected' }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Delete selected'), 'click', 'https://example.com', expect.anything());
    expect(r.declined).toBe(true);
    expect(calls).toEqual([]);
  });

  it('types into an ordinary field and picks an ordinary option without asking', async () => {
    const { b, calls } = fakeBrowser({ names: { 1: 'Name', 2: 'Country' } });
    const confirm = vi.fn(async () => false);
    await executeTool('type', { ref: 1, text: 'x' }, ctxFor(b, { confirm }));
    await executeTool('select_option', { ref: 2, option: 'Korea' }, ctxFor(b, { confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toEqual(['type 1', 'select 2 Korea']);
  });
});
