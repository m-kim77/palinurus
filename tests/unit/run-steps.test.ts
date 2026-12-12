import { describe, expect, it } from 'vitest';
import { formatRunHead, outcomeLines, RUN_STEPS, STEP_TOOLS, stopsRun, tagPart, validateSteps, type StepOutcome } from '../../src/lib/agent/run-steps';

describe('validateSteps', () => {
  it('accepts a list of known tools with their arguments and keeps the arguments apart from the tool name', () => {
    const r = validateSteps([
      { tool: 'click', ref: 3 },
      { tool: 'type', ref: '5', text: 'hello', submit: false },
      { tool: 'select_option', ref: 7, option: 'Blue' },
      { tool: 'press_key', key: 'Tab' },
      { tool: 'hover', ref: 2 },
      { tool: 'scroll', direction: 'down' },
      { tool: 'wait', seconds: 1 },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.steps.map((s) => s.tool)).toEqual(['click', 'type', 'select_option', 'press_key', 'hover', 'scroll', 'wait']);
    expect(r.steps[1].args).toEqual({ ref: '5', text: 'hello', submit: false });
    expect(r.steps[0].args).not.toHaveProperty('tool');
  });

  it('offers exactly the page-action tools, and no navigation, eval, vault or nested run', () => {
    expect([...STEP_TOOLS].sort()).toEqual(['click', 'hover', 'press_key', 'scroll', 'select_option', 'type', 'wait']);
  });

  it.each([
    [[], /at least 1/],
    [Array.from({ length: RUN_STEPS.max + 1 }, () => ({ tool: 'wait' })), /at most 10/],
    ['click', /array/],
    [undefined, /array/],
  ])('refuses a list of the wrong size or shape: %j', (raw, why) => {
    const r = validateSteps(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });

  it.each(['navigate', 'evaluate_js', 'run_steps', 'fill_saved', 'fill_identity', 'fill_form', 'go_back', 'upload_file', 'drag'])('refuses %s with a reason that names run_steps', (tool) => {
    const r = validateSteps([{ tool: 'click', ref: 1 }, { tool }]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/Nothing was run/);
      expect(r.error).toContain(`Step 2`);
      expect(r.error).toContain(tool);
    }
  });

  it('names every missing argument, by step, and runs nothing', () => {
    const r = validateSteps([{ tool: 'click' }, { tool: 'type', ref: 4 }, { tool: 'select_option', ref: 1 }, { tool: 'press_key' }, { tool: 'scroll', direction: 'sideways' }, { tool: 'hover', ref: 'abc' }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/Nothing was run/);
    expect(r.error).toMatch(/Step 1: click needs ref/);
    expect(r.error).toMatch(/Step 2: type needs text/);
    expect(r.error).toMatch(/Step 3: select_option needs option/);
    expect(r.error).toMatch(/Step 4: press_key needs key/);
    expect(r.error).toMatch(/Step 5: scroll direction must be/);
    expect(r.error).toMatch(/Step 6: hover needs ref/);
  });

  it('refuses a step that is not an object', () => {
    const r = validateSteps(['click 3']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Step 1: .*object/);
  });

  it('allows an empty text for type (clearing a field)', () => {
    expect(validateSteps([{ tool: 'type', ref: 1, text: '' }]).ok).toBe(true);
  });
});

const o = (n: number, status: StepOutcome['status'], extra: Partial<StepOutcome> = {}): StepOutcome => ({ n, label: `Step label ${n}`, status, detail: `detail ${n}`, ...extra });

describe('stop rules', () => {
  it('goes on after a step that was done in place', () => {
    expect(stopsRun(o(1, 'done'))).toBe(false);
  });
  it.each([
    ['failed', o(1, 'failed')],
    ['declined', o(1, 'declined')],
    ['navigated', o(1, 'done', { navigated: true })],
    ['opened a dialog', o(1, 'done', { dialog: true })],
  ])('stops after a step that %s', (_why, outcome) => {
    expect(stopsRun(outcome)).toBe(true);
  });
});

describe('outcome lines and head', () => {
  it('writes one line per step, with done / failed / declined / not run and the reason', () => {
    const text = outcomeLines([o(1, 'done'), o(2, 'failed'), o(3, 'not_run')]);
    expect(text.split('\n')).toEqual(['1. done — Step label 1: detail 1', '2. failed — Step label 2: detail 2', '3. not run — Step label 3']);
  });

  it('says when a done step moved the page or opened a dialog', () => {
    const text = outcomeLines([o(1, 'done', { navigated: true }), o(2, 'done', { dialog: true })]);
    expect(text).toMatch(/1\. done — .*the page moved to another document/);
    expect(text).toMatch(/2\. done — .*opened a dialog/);
  });

  it('heads a full run with the count', () => {
    expect(formatRunHead([o(1, 'done'), o(2, 'done')])).toBe('run_steps: all 2 steps done.');
  });

  it('heads a stopped run with where and why it stopped', () => {
    expect(formatRunHead([o(1, 'done'), o(2, 'declined'), o(3, 'not_run')])).toBe('run_steps: 1 of 3 steps done; stopped at step 2 (declined by the user).');
    expect(formatRunHead([o(1, 'failed'), o(2, 'not_run')])).toBe('run_steps: 0 of 2 steps done; stopped at step 1 (failed).');
    expect(formatRunHead([o(1, 'done', { navigated: true }), o(2, 'not_run')])).toBe('run_steps: 1 of 2 steps done; stopped after step 1 (the page moved to another document).');
    expect(formatRunHead([o(1, 'done', { dialog: true }), o(2, 'not_run')])).toBe('run_steps: 1 of 2 steps done; stopped after step 1 (a dialog opened).');
  });

  it('tags a part of a step result with its step number', () => {
    expect(tagPart(2, 'Network requests triggered:\nGET /a → 200')).toBe('[step 2] Network requests triggered:\nGET /a → 200');
    expect(tagPart(2, '')).toBe('');
  });
});
