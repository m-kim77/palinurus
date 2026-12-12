import { describe, expect, it } from 'vitest';
import { fieldCall, fieldLines, FILL_FORM, validateFields, type FieldMeta } from '../../src/lib/agent/fill-form';

describe('validateFields', () => {
  it('accepts 1–30 { ref, value } with text, boolean or saved values', () => {
    const r = validateFields([{ ref: 1, value: 'Kim' }, { ref: '2', value: true }, { ref: 3, saved: 'login' }], { vault: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.fields).toEqual([{ ref: 1, value: 'Kim' }, { ref: 2, value: true }, { ref: 3, saved: 'login' }]);
  });

  it.each([
    [[], /at least 1/],
    [Array.from({ length: FILL_FORM.max + 1 }, (_, i) => ({ ref: i + 1, value: 'x' })), /at most 30/],
    [{ ref: 1, value: 'x' }, /array/],
  ])('refuses a list of the wrong size or shape', (raw, why) => {
    const r = validateFields(raw, { vault: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });

  it('names fields without a ref or a value, and fills nothing', () => {
    const r = validateFields([{ value: 'x' }, { ref: 2 }, { ref: 3, value: { a: 1 } }], { vault: false });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/Nothing was filled/);
    expect(r.error).toMatch(/Field 1: needs ref/);
    expect(r.error).toMatch(/Field 2: needs value/);
    expect(r.error).toMatch(/Field 3: value must be text, a number or true\/false/);
  });

  it('refuses a saved reference when no vault entry is available', () => {
    const r = validateFields([{ ref: 1, saved: 'pw' }], { vault: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/saved values are not available/);
  });

  it('turns numbers into text', () => {
    const r = validateFields([{ ref: 1, value: 42 }], { vault: false });
    expect(r.ok && r.fields[0]).toEqual({ ref: 1, value: '42' });
  });
});

const meta = (m: Partial<FieldMeta>): FieldMeta => ({ found: true, tag: 'input', inputType: 'text', role: 'textbox', ...m });

describe('fieldCall: the single call a field stands for', () => {
  it('types into text inputs, textareas and editable elements, replacing what is there', () => {
    expect(fieldCall({ ref: 1, value: 'Kim' }, meta({}))).toEqual({ tool: 'type', args: { ref: 1, text: 'Kim', clear: true } });
    expect(fieldCall({ ref: 2, value: 'note' }, meta({ tag: 'textarea', inputType: '' }))).toEqual({ tool: 'type', args: { ref: 2, text: 'note', clear: true } });
    expect(fieldCall({ ref: 3, value: 'x' }, meta({ tag: 'div', inputType: '', editable: true }))).toEqual({ tool: 'type', args: { ref: 3, text: 'x', clear: true } });
  });

  it('never submits: no Enter after typing', () => {
    const call = fieldCall({ ref: 1, value: 'Kim' }, meta({}));
    expect('tool' in call && call.args.submit).toBeFalsy();
  });

  it('chooses an option in a select by its text or value', () => {
    expect(fieldCall({ ref: 4, value: 'Seoul' }, meta({ tag: 'select', inputType: '', role: 'combobox' }))).toEqual({ tool: 'select_option', args: { ref: 4, option: 'Seoul' } });
  });

  it('clicks a checkbox only when it is not already as asked', () => {
    expect(fieldCall({ ref: 5, value: true }, meta({ inputType: 'checkbox', checked: false }))).toEqual({ tool: 'click', args: { ref: 5 } });
    expect(fieldCall({ ref: 5, value: true }, meta({ inputType: 'checkbox', checked: true }))).toEqual({ already: 'already ticked' });
    expect(fieldCall({ ref: 5, value: 'false' }, meta({ inputType: 'checkbox', checked: true }))).toEqual({ tool: 'click', args: { ref: 5 } });
    expect(fieldCall({ ref: 5, value: false }, meta({ inputType: 'checkbox', checked: false }))).toEqual({ already: 'already unticked' });
  });

  it('ticks a radio button, and explains that one cannot be unticked', () => {
    expect(fieldCall({ ref: 6, value: true }, meta({ inputType: 'radio', checked: false }))).toEqual({ tool: 'click', args: { ref: 6 } });
    const off = fieldCall({ ref: 6, value: false }, meta({ inputType: 'radio', checked: true }));
    expect('error' in off && off.error).toMatch(/cannot be unticked/);
  });

  it('refuses a checkbox value that is not true or false', () => {
    const r = fieldCall({ ref: 5, value: 'maybe' }, meta({ inputType: 'checkbox', checked: false }));
    expect('error' in r && r.error).toMatch(/true or false/);
  });

  it('fills a saved value through fill_saved', () => {
    expect(fieldCall({ ref: 7, saved: 'login' }, meta({ inputType: 'password' }))).toEqual({ tool: 'fill_saved', args: { ref: 7, key: 'login' } });
  });

  it('refuses buttons, links and elements that are gone', () => {
    const btn = fieldCall({ ref: 8, value: 'x' }, meta({ tag: 'button', inputType: '', role: 'button' }));
    expect('error' in btn && btn.error).toMatch(/not a field/);
    const sub = fieldCall({ ref: 8, value: 'x' }, meta({ inputType: 'submit', role: 'button' }));
    expect('error' in sub && sub.error).toMatch(/not a field/);
    const gone = fieldCall({ ref: 9, value: 'x' }, { found: false });
    expect('error' in gone && gone.error).toMatch(/ref 9 not found/);
  });
});

describe('fieldLines', () => {
  it('writes one line per field: set, unchanged, failed, declined or not tried', () => {
    const text = fieldLines([
      { ref: 1, status: 'done', detail: 'Typed "Kim" into [1]' },
      { ref: 2, status: 'unchanged', detail: 'already ticked' },
      { ref: 3, status: 'failed', detail: 'ref 3 not found' },
      { ref: 4, status: 'declined', detail: 'the user declined' },
      { ref: 5, status: 'not_run', detail: '' },
    ]);
    expect(text.split('\n')).toEqual(['[1] set — Typed "Kim" into [1]', '[2] unchanged — already ticked', '[3] failed — ref 3 not found', '[4] declined — the user declined', '[5] not tried']);
  });
});
