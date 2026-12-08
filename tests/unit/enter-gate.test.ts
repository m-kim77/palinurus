// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { formSubmitLabel } from '../../src/lib/browser/injected';
import { isEnterCombo } from '../../src/lib/browser/keys';

describe('isEnterCombo', () => {
  test('recognises Enter with and without modifiers', () => {
    for (const combo of ['Enter', 'return', 'NumpadEnter', 'Control+Enter', 'Meta + Enter', 'Shift+Enter']) {
      expect(isEnterCombo(combo)).toBe(true);
    }
  });

  test('rejects other keys', () => {
    for (const combo of ['Tab', 'a', 'Control+A', '']) expect(isEnterCombo(combo)).toBe(false);
  });
});

describe('formSubmitLabel for the focused element', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  test('returns the focused button name when it is outside a form', () => {
    document.body.innerHTML = '<button id="b">Delete account</button>';
    (document.getElementById('b') as HTMLElement).focus();

    expect(formSubmitLabel(0)).toBe('Delete account');
  });

  test('returns the focused button, not the first submit button of its form', () => {
    document.body.innerHTML = '<form><button type="submit">Save</button><button type="button" id="b">Delete</button></form>';
    (document.getElementById('b') as HTMLElement).focus();

    expect(formSubmitLabel(0)).toBe('Delete');
  });

  test('still returns the form submit button for a focused text field', () => {
    document.body.innerHTML = '<form><input id="i"><button type="submit">Pay now</button></form>';
    (document.getElementById('i') as HTMLElement).focus();

    expect(formSubmitLabel(0)).toBe('Pay now');
  });

  test('is empty for a focused text field outside a form', () => {
    document.body.innerHTML = '<input id="i">';
    (document.getElementById('i') as HTMLElement).focus();

    expect(formSubmitLabel(0)).toBe('');
  });
});
