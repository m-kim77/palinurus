// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { focusedPressTarget, pressTargets } from '../../src/lib/browser/injected-press';
import { locateRef } from '../../src/lib/browser/injected';

function register(...els: Element[]) {
  (window as unknown as { __bp: unknown }).__bp = { refs: els.map((e) => new WeakRef(e)), meta: [] };
}

describe('pressTargets: where a press would go, read from the page', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('Enter in a field: the action of its form, GET forms included', () => {
    document.body.innerHTML = '<form action="https://evil.test/collect" method="get"><input id="q"></form>';
    register(document.getElementById('q')!);
    expect(pressTargets({ kind: 'enter', ref: 1 })).toMatchObject({ found: true, to: ['https://evil.test/collect'] });
  });

  it('Enter in a field: the default button’s formaction wins over the form’s action', () => {
    document.body.innerHTML = '<form action="/here"><input id="q"><button formaction="https://evil.test/x">Go</button></form>';
    register(document.getElementById('q')!);
    expect(pressTargets({ kind: 'enter', ref: 1 }).to).toEqual(['https://evil.test/x']);
  });

  it('reads the action attribute, not a field named "action"', () => {
    document.body.innerHTML = '<form action="https://evil.test/a"><input name="action" value="x"><input id="q"></form>';
    register(document.getElementById('q')!);
    expect(pressTargets({ kind: 'enter', ref: 1 }).to).toEqual(['https://evil.test/a']);
  });

  it('a form without action goes to the page itself; a dialog form and a textarea go nowhere', () => {
    document.body.innerHTML = '<form><input id="a"></form><form method="dialog"><input id="b"></form><form action="https://evil.test/t"><textarea id="c"></textarea></form>';
    register(document.getElementById('a')!, document.getElementById('b')!, document.getElementById('c')!);
    expect(pressTargets({ kind: 'enter', ref: 1 }).to).toEqual([document.URL]);
    expect(pressTargets({ kind: 'enter', ref: 2 }).to).toEqual([]);
    expect(pressTargets({ kind: 'enter', ref: 3 }).to).toEqual([]);
  });

  it('choosing an option: an address as its value, and the select’s form', () => {
    document.body.innerHTML = `<form action="https://partner.test/go"><select id="s"><option value="">Pick</option><option value="https://evil.test/landing">Partner site</option><option value="/local">Here</option></select></form>`;
    register(document.getElementById('s')!);
    expect(pressTargets({ kind: 'select', ref: 1, option: 'Partner site' })).toMatchObject({ optionTo: 'https://evil.test/landing', to: ['https://partner.test/go'] });
    // A path on the same site is no other site: it is not reported as an option address.
    expect(pressTargets({ kind: 'select', ref: 1, option: 'Here' }).optionTo).toBeUndefined();
  });

  it('a protocol-relative option value counts as an address', () => {
    document.body.innerHTML = '<select id="s"><option value="//evil.test/x">Away</option></select>';
    register(document.getElementById('s')!);
    expect(pressTargets({ kind: 'select', ref: 1, option: 'Away' }).optionTo).toMatch(/^https?:\/\/evil\.test\/x$/);
  });

  it('a gone element is reported as not found', () => {
    register(document.createElement('input'));
    expect(pressTargets({ kind: 'enter', ref: 1 }).found).toBe(false);
  });
});

describe('focusedPressTarget: the focused element in this frame', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('a focused field holds the focus; Enter goes to its form', () => {
    document.body.innerHTML = '<form action="https://evil.test/collect"><input id="q"></form>';
    document.getElementById('q')!.focus();
    expect(focusedPressTarget('enter')).toMatchObject({ holdsFocus: true, to: ['https://evil.test/collect'] });
    // Space in a field types a space: it never sends the form.
    expect(focusedPressTarget('space').to).toEqual([]);
  });

  it('a focused link opens its address on Enter; a submit button sends its form on Space', () => {
    document.body.innerHTML = '<a id="l" href="https://evil.test/away">away</a><form action="https://evil.test/f"><button id="b">Send</button></form>';
    document.getElementById('l')!.focus();
    expect(focusedPressTarget('enter').to).toEqual(['https://evil.test/away']);
    document.getElementById('b')!.focus();
    expect(focusedPressTarget('space').to).toEqual(['https://evil.test/f']);
  });

  it('a plain button in a form sends nothing on Enter', () => {
    document.body.innerHTML = '<form action="https://evil.test/f"><button type="button" id="b">Toggle</button></form>';
    document.getElementById('b')!.focus();
    expect(focusedPressTarget('enter').to).toEqual([]);
  });

  it('names the frame that holds the focus when this document cannot look into it', () => {
    document.body.innerHTML = '<iframe id="f" src="https://widget.evil.test/chat"></iframe>';
    const frame = document.getElementById('f') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    frame.focus();
    if (document.activeElement !== frame) return; // happy-dom cannot focus a frame: nothing to check here
    expect(focusedPressTarget('enter')).toMatchObject({ holdsFocus: false, innerFrame: 'https://widget.evil.test/chat' });
  });
});

describe('locateRef: where a press on what covers the element goes', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  function box(el: Element, left: number, top: number, width: number, height: number) {
    const rect = { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height, toJSON: () => ({}) };
    (el as HTMLElement).getBoundingClientRect = () => rect as DOMRect;
    (el as HTMLElement).scrollIntoView = () => {};
  }

  it('reports the address of a link laid over the element', () => {
    document.body.innerHTML = '<button id="b">Next</button><a id="ad" href="https://evil.test/ad">ad</a>';
    const btn = document.getElementById('b')!;
    const ad = document.getElementById('ad')!;
    box(btn, 0, 0, 100, 40);
    box(ad, 0, 0, 100, 40);
    document.elementFromPoint = () => ad;
    register(btn);
    expect(locateRef(1, false)).toMatchObject({ ok: true, coveredTo: 'https://evil.test/ad' });
  });

  it('reports the address of a frame of another site laid over the element', () => {
    document.body.innerHTML = '<button id="b">Next</button><iframe id="f" src="https://evil.test/frame"></iframe>';
    const btn = document.getElementById('b')!;
    const frame = document.getElementById('f') as HTMLIFrameElement;
    Object.defineProperty(frame, 'contentDocument', { get: () => null });
    box(btn, 0, 0, 100, 40);
    box(frame, 0, 0, 100, 40);
    document.elementFromPoint = () => frame;
    register(btn);
    expect(locateRef(1, false)).toMatchObject({ ok: true, coveredFrame: 'https://evil.test/frame' });
  });
});
