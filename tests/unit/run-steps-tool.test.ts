import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import { makeSitePolicy } from '../../src/lib/agent/sites';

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
const { networkLog } = await import('../../src/lib/browser/network');

setLang('en');

interface FakeOpts {
  names?: Record<number, string>;
  /** Refs whose element is a password field (type marks the value secret). */
  secret?: number[];
  /** Refs that are gone: actions on them throw. */
  gone?: number[];
  /** Clicking this ref loads another document. */
  navigatesOn?: number;
  /** Clicking this ref brings up a reCAPTCHA frame. */
  captchaOn?: number;
  url?: string;
  fields?: Record<number, { tag: string; inputType?: string; role?: string; checked?: boolean }>;
}

function fakeBrowser(opts: FakeOpts = {}) {
  const calls: string[] = [];
  let doc = 'doc-1';
  let captcha = false;
  let snapshots = 0;
  const target = (ref: number) => ({ role: 'textbox', name: `field ${ref}`, tag: 'input', inputType: opts.secret?.includes(ref) ? 'password' : 'text' });
  const fail = (ref: number) => {
    if (opts.gone?.includes(ref)) throw new Error(`ref ${ref} not found on the current page. Call get_page to get fresh refs.`);
  };
  const b = {
    tabId: 9,
    lastTarget: undefined as unknown,
    lastDropTarget: undefined,
    lastSelected: undefined as unknown,
    tab: async () => ({ id: 9, url: opts.url ?? 'https://example.com/form', title: 'Form' }),
    secretFieldNear: async () => false,
    describe: async (ref: number) => (opts.names?.[ref] != null ? { role: 'button', name: opts.names[ref], tag: 'button' } : undefined),
    submitLabel: async () => '',
    navTarget: async () => '',
    click: vi.fn(async (ref: number) => {
      fail(ref);
      calls.push(`click ${ref}`);
      b.lastTarget = { role: 'button', name: opts.names?.[ref] ?? `b${ref}`, tag: 'button' };
      if (opts.navigatesOn === ref) doc = 'doc-2';
      if (opts.captchaOn === ref) captcha = true;
      return `Clicked [${ref}] <button>`;
    }),
    type: vi.fn(async (ref: number, text: string, _opts?: { clear?: boolean; submit?: boolean }) => {
      fail(ref);
      calls.push(`type ${ref} ${text}`);
      b.lastTarget = target(ref);
      return `Typed ${JSON.stringify(text)} into [${ref}]`;
    }),
    select: vi.fn(async (ref: number, option: string) => {
      fail(ref);
      calls.push(`select ${ref} ${option}`);
      b.lastTarget = { role: 'combobox', name: `select ${ref}`, tag: 'select' };
      b.lastSelected = { value: option.toLowerCase(), label: option };
      return `Selected "${option}" in [${ref}]`;
    }),
    hover: vi.fn(async (ref: number) => {
      fail(ref);
      calls.push(`hover ${ref}`);
      return `Hovered [${ref}]`;
    }),
    pressKey: vi.fn(async (key: string) => {
      calls.push(`press ${key}`);
    }),
    fieldState: async (ref: number) => (opts.fields?.[ref] ? { found: true, inputType: '', role: '', ...opts.fields[ref] } : opts.gone?.includes(ref) ? { found: false } : { found: true, tag: 'input', inputType: 'text', role: 'textbox' }),
    documentMark: async () => doc,
    captchaProbe: async () => ({
      url: 'https://example.com/form',
      title: 'Form',
      frames: captcha ? [{ src: 'https://www.google.com/recaptcha/api2/anchor?k=x', visible: true }] : [],
      widgets: [],
      cfMarkers: [],
      plain: [],
    }),
    snapshotText: vi.fn(async () => {
      snapshots += 1;
      return `<page_snapshot>\nURL: https://example.com/form\n${doc} snapshot ${snapshots}\n</page_snapshot>`;
    }),
    screenshot: async () => '',
    settle: async () => {},
  };
  return { b, calls };
}

const ctxFor = (b: unknown, extra: object = {}) => ({ browser: b as never, folders: [], vision: false, ...extra });

describe('run_steps', () => {
  it('runs the steps in order and returns one line per step and one page result', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool(
      'run_steps',
      {
        steps: [
          { tool: 'type', ref: 1, text: 'Kim' },
          { tool: 'select_option', ref: 2, option: 'Seoul' },
          { tool: 'click', ref: 3 },
        ],
      },
      ctxFor(b),
    );
    expect(r.error).toBeFalsy();
    expect(calls).toEqual(['type 1 Kim', 'select 2 Seoul', 'click 3']);
    expect(r.text).toMatch(/^run_steps: all 3 steps done\./);
    expect(r.text).toMatch(/1\. done — .*Typed "Kim"/);
    expect(r.text).toMatch(/3\. done — .*Clicked \[3\]/);
    expect(b.snapshotText).toHaveBeenCalledTimes(1);
    expect(r.steps?.map((s) => s.action)).toEqual(['type', 'select', 'click']);
  });

  it('runs nothing when the list is invalid', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'navigate', url: 'https://x.test' }] }, ctxFor(b));
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/Nothing was run/);
    expect(calls).toEqual([]);
  });

  it('stops after a failed step, reports the rest as not run, and keeps what was done', async () => {
    const { b, calls } = fakeBrowser({ gone: [2] });
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }, { tool: 'click', ref: 3 }] }, ctxFor(b));
    expect(r.error).toBe(true);
    expect(calls).toEqual(['click 1']);
    expect(r.text).toMatch(/stopped at step 2 \(failed\)/);
    expect(r.text).toMatch(/2\. failed — .*ref 2 not found/);
    expect(r.text).toMatch(/3\. not run — /);
    expect(r.steps?.length).toBe(1);
    expect(r.text).toMatch(/<page_snapshot>/);
  });

  it('asks before a risky step at that step, naming it, and stops as declined when the user says no', async () => {
    const { b, calls } = fakeBrowser({ names: { 3: 'Pay now' } });
    const confirm = vi.fn(async () => false);
    const r = await executeTool('run_steps', { steps: [{ tool: 'type', ref: 1, text: 'Kim' }, { tool: 'click', ref: 3 }, { tool: 'click', ref: 4 }] }, ctxFor(b, { confirm }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith('Pay now', 'click', 'https://example.com', expect.objectContaining({ step: 'step 2 of 3 of run_steps' }));
    expect(calls).toEqual(['type 1 Kim']);
    expect(r.declined).toBe(true);
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/2\. declined — /);
    expect(r.text).toMatch(/3\. not run/);
    expect(r.text).toMatch(/Do not retry/);
  });

  it('goes on after a risky step the user allowed', async () => {
    const { b, calls } = fakeBrowser({ names: { 3: 'Pay now' } });
    const confirm = vi.fn(async () => ({ ok: true, note: "This action waited for the user's confirmation in the Palinurus side panel; the user allowed it." }));
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 3 }, { tool: 'click', ref: 4 }] }, ctxFor(b, { confirm }));
    expect(calls).toEqual(['click 3', 'click 4']);
    expect(r.declined).toBeFalsy();
    expect(r.text).toMatch(/\[step 1\] This action waited for the user's confirmation/);
  });

  it('stops after a step that moved the tab to another document and sends the whole new page', async () => {
    const { b, calls } = fakeBrowser({ navigatesOn: 1 });
    const memo = {};
    await executeTool('get_page', {}, ctxFor(b, { memo }));
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }] }, ctxFor(b, { memo }));
    expect(calls).toEqual(['click 1']);
    expect(r.text).toMatch(/stopped after step 1 \(the page moved to another document\)/);
    expect(r.text).toMatch(/2\. not run/);
    expect(r.text).toMatch(/<page_snapshot>[\s\S]*doc-2/);
    expect(r.error).toBeFalsy();
  });

  it('masks a value typed into a password field in the line, the label and the recorded step', async () => {
    const { b } = fakeBrowser({ secret: [2] });
    const activeSecrets = new Set<string>();
    const r = await executeTool('run_steps', { steps: [{ tool: 'type', ref: 1, text: 'kim' }, { tool: 'type', ref: 2, text: 'hunter2-pass' }] }, ctxFor(b, { activeSecrets }));
    expect(r.text).not.toContain('hunter2-pass');
    expect(r.secretValues).toEqual(['hunter2-pass']);
    expect(activeSecrets.has('hunter2-pass')).toBe(true);
    expect(r.steps?.[1]).toMatchObject({ action: 'type', secret: true });
    expect(JSON.stringify(r.steps)).not.toContain('hunter2-pass');
    expect(r.label ?? '').not.toContain('hunter2-pass');
  });

  it('keeps the site limit on every step', async () => {
    const { b, calls } = fakeBrowser({ url: 'https://elsewhere.test/' });
    const sites = makeSitePolicy('example.com', '')!;
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }] }, ctxFor(b, { sites }));
    expect(calls).toEqual([]);
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/1\. failed — .*not allowed on this page/);
  });

  it('is refused in a look-only run', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('run_steps', { steps: [{ tool: 'hover', ref: 1 }] }, ctxFor(b, { readOnly: true }));
    expect(r.error).toBe(true);
    expect(calls).toEqual([]);
  });

  it('marks each step in the network log with its run and number', async () => {
    const { b } = fakeBrowser();
    const begin = vi.spyOn(networkLog, 'beginAction');
    await executeTool('run_steps', { steps: [{ tool: 'hover', ref: 1 }, { tool: 'press_key', key: 'Tab' }] }, ctxFor(b));
    expect(begin.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/run_steps 1\/2: .*Hover \[1\]/), expect.stringMatching(/run_steps 2\/2: .*Key Tab/)]);
    begin.mockRestore();
  });
});

describe('run_steps and CAPTCHAs', () => {
  it('stops after a step that brought up a CAPTCHA, and the steps after it are not run', async () => {
    const { b, calls } = fakeBrowser({ captchaOn: 1 });
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 1 }, { tool: 'click', ref: 2 }] }, ctxFor(b));
    expect(calls).toEqual(['click 1']);
    expect(r.text).toMatch(/stopped after step 1 \(a CAPTCHA appeared\)/);
    expect(r.text).toMatch(/2\. not run/);
    expect(r.text).toMatch(/A CAPTCHA \(reCAPTCHA\) is shown on this page/);
  });

  it('does not wait for the user on a CAPTCHA after a declined step', async () => {
    const { b } = fakeBrowser({ names: { 2: 'Pay now' }, captchaOn: 1 });
    const captchaNotice = vi.fn(() => ({ skipped: new Promise<void>(() => {}), close: () => {} }));
    const confirm = vi.fn(async () => false);
    // The CAPTCHA appears at step 1 here, but the declined case is checked with a CAPTCHA already up:
    const r = await executeTool('run_steps', { steps: [{ tool: 'click', ref: 2 }] }, ctxFor(b, { confirm, captchaNotice }));
    expect(r.declined).toBe(true);
    expect(captchaNotice).not.toHaveBeenCalled();
  });
});

describe('fill_form stops', () => {
  it('stops at a field that brought up a CAPTCHA', async () => {
    const { b, calls } = fakeBrowser({ captchaOn: 3, fields: { 3: { tag: 'input', inputType: 'checkbox', role: 'checkbox', checked: false } } });
    const r = await executeTool('fill_form', { fields: [{ ref: 3, value: true }, { ref: 4, value: 'x' }] }, ctxFor(b));
    expect(calls).toEqual(['click 3']);
    expect(r.text).toMatch(/A CAPTCHA appeared after \[3\]/);
  });
});

describe('fill_form', () => {
  it('fills every field and never presses Enter', async () => {
    const { b, calls } = fakeBrowser({ fields: { 2: { tag: 'select', role: 'combobox' }, 3: { tag: 'input', inputType: 'checkbox', checked: false } } });
    const r = await executeTool('fill_form', { fields: [{ ref: 1, value: 'Kim' }, { ref: 2, value: 'Seoul' }, { ref: 3, value: true }] }, ctxFor(b));
    expect(calls).toEqual(['type 1 Kim', 'select 2 Seoul', 'click 3']);
    expect(b.type.mock.calls[0][2]).toMatchObject({ submit: false });
    expect(r.text).toMatch(/^fill_form: 3 of 3 fields as asked\. fill_form pressed no submit button/);
    expect(r.text).toMatch(/\[1\] set — Typed "Kim"/);
    expect(b.snapshotText).toHaveBeenCalledTimes(1);
    expect(r.steps?.map((s) => s.action)).toEqual(['type', 'select', 'click']);
  });

  it('tries every field: one that fails does not stop the others', async () => {
    const { b, calls } = fakeBrowser({ gone: [2] });
    const r = await executeTool('fill_form', { fields: [{ ref: 1, value: 'a' }, { ref: 2, value: 'b' }, { ref: 3, value: 'c' }] }, ctxFor(b));
    expect(calls).toEqual(['type 1 a', 'type 3 c']);
    expect(r.text).toMatch(/\[2\] failed — ref 2 not found/);
    expect(r.text).toMatch(/2 of 3 fields as asked; 1 failed/);
    expect(r.error).toBe(true);
  });

  it('leaves a checkbox that is already as asked', async () => {
    const { b, calls } = fakeBrowser({ fields: { 3: { tag: 'input', inputType: 'checkbox', checked: true } } });
    const r = await executeTool('fill_form', { fields: [{ ref: 3, value: true }] }, ctxFor(b));
    expect(calls).toEqual([]);
    expect(r.text).toMatch(/\[3\] unchanged — already ticked/);
  });

  it('hides a typed password exactly as type does', async () => {
    const { b } = fakeBrowser({ secret: [2] });
    const r = await executeTool('fill_form', { fields: [{ ref: 1, value: 'kim' }, { ref: 2, value: 'p4ss-word-x' }] }, ctxFor(b));
    expect(r.text).not.toContain('p4ss-word-x');
    expect(r.secretValues).toEqual(['p4ss-word-x']);
    expect(r.steps?.[1]).toMatchObject({ action: 'type', secret: true });
  });

  it('fills nothing when the list is invalid', async () => {
    const { b, calls } = fakeBrowser();
    const r = await executeTool('fill_form', { fields: [{ ref: 1 }] }, ctxFor(b));
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/Nothing was filled/);
    expect(calls).toEqual([]);
  });
});
