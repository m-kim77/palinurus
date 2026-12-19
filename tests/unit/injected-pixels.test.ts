// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { endPixelCheck, hidePixelSet, preparePixelCheck, probePixelValue } from '../../src/lib/browser/injected-pixels';

function box(el: Element, left: number, top: number, width: number, height: number): void {
  (el as HTMLElement).getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  (el as HTMLElement).scrollIntoView = () => {};
}

function register(...els: Element[]): void {
  (window as any).__bp = { refs: els.map((e) => new WeakRef(e)), meta: [] };
}

beforeEach(() => {
  document.querySelectorAll('[data-palinurus]').forEach((e) => e.remove());
  document.body.innerHTML = '';
  delete (window as any).__bp;
  delete (window as any).__bpPixel;
  Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 300, configurable: true });
});

describe('preparePixelCheck', () => {
  it('covers a checkbox and its label, padded, and hides and restores exactly their style attributes', async () => {
    document.body.innerHTML = '<input id="c" type="checkbox" style="margin: 0"><label for="c" id="l" style="color: red">Yes</label><p id="o">other</p>';
    const [c, l, o] = ['c', 'l', 'o'].map((id) => document.getElementById(id)!);
    box(c, 20, 30, 4, 4);
    box(l, 30, 28, 40, 16);
    register(c);
    const p = preparePixelCheck(1, false, false);
    expect(p.applies).toBe(true);
    expect(p.region).toEqual({ x: 16, y: 24, width: 58, height: 24 });
    await hidePixelSet(true);
    expect(c.style.visibility).toBe('hidden');
    expect(l.style.getPropertyPriority('visibility')).toBe('important');
    expect(o.getAttribute('style')).toBeNull();
    hidePixelSet(false);
    expect(c.getAttribute('style')).toBe('margin: 0');
    expect(l.getAttribute('style')).toBe('color: red');
    expect(o.getAttribute('style')).toBeNull();
  });

  it('adds the drawn sibling of a transparent control, but not another control', () => {
    document.body.innerHTML = '<div><input id="c" type="checkbox"><span id="s"></span><input id="n" type="checkbox"></div>';
    const [c, s, n] = ['c', 's', 'n'].map((id) => document.getElementById(id)!);
    box(c, 10, 10, 40, 20);
    box(s, 10, 10, 40, 20);
    box(n, 10, 10, 40, 20);
    register(c);
    preparePixelCheck(1, false, false);
    hidePixelSet(true);
    expect(s.style.visibility).toBe('hidden');
    expect(n.style.visibility).toBe('');
    endPixelCheck();
    expect(s.getAttribute('style')).toBeNull();
  });

  it('does not take a sibling that is laid over the control: it hides the control, it is not what is seen of it', () => {
    document.body.innerHTML = '<div><input id="c" type="text"><div id="cover"></div></div>';
    const [c, cover] = ['c', 'cover'].map((id) => document.getElementById(id)!);
    box(c, 10, 10, 100, 20);
    box(cover, 10, 10, 100, 20);
    document.elementFromPoint = () => cover;
    c.style.opacity = '1';
    register(c);
    preparePixelCheck(1, false, false);
    hidePixelSet(true);
    expect(cover.style.visibility).toBe('');
    expect(c.style.visibility).toBe('hidden');
    // A see-through control under its drawing: the drawing is what is seen.
    endPixelCheck();
    c.style.opacity = '0.01';
    preparePixelCheck(1, false, false);
    hidePixelSet(true);
    expect(cover.style.visibility).toBe('hidden');
    endPixelCheck();
    c.style.opacity = '1';
    document.elementFromPoint = () => c;
    preparePixelCheck(1, false, false);
    hidePixelSet(true);
    expect(cover.style.visibility).toBe('hidden');
  });

  it('for a label takes its control too', () => {
    document.body.innerHTML = '<label id="l" for="c">Yes</label><input id="c" type="checkbox">';
    const [l, c] = ['l', 'c'].map((id) => document.getElementById(id)!);
    box(l, 10, 10, 30, 14);
    box(c, 50, 10, 14, 14);
    register(l);
    const p = preparePixelCheck(1, true, false);
    expect(p.region).toEqual({ x: 6, y: 6, width: 62, height: 22 });
    hidePixelSet(true);
    expect(c.style.visibility).toBe('hidden');
  });

  it('does not apply to a button or link when only controls are checked', () => {
    document.body.innerHTML = '<button id="b">Go</button><input id="s" type="submit"><a id="a" href="#">x</a>';
    const els = ['b', 's', 'a'].map((id) => document.getElementById(id)!);
    els.forEach((e) => box(e, 10, 10, 50, 20));
    register(...els);
    for (let i = 1; i <= 3; i++) expect(preparePixelCheck(i, true, false)).toEqual({ applies: false });
  });

  it('gives no region for an element off the viewport or without a box, and leaves no style behind', () => {
    document.body.innerHTML = '<input id="c" style="color: blue"><input id="d">';
    const [c, d] = ['c', 'd'].map((id) => document.getElementById(id)!);
    box(c, 500, 500, 20, 20);
    box(d, 0, 0, 0, 0);
    register(c, d);
    expect(preparePixelCheck(1, false, false)).toEqual({ applies: true });
    expect(c.getAttribute('style')).toBe('color: blue');
    expect(preparePixelCheck(2, false, false)).toEqual({ applies: true });
  });

  it('hides the locate highlight and brings its style back with everything else', () => {
    document.body.innerHTML = '<input id="c"><div data-palinurus="highlight" style="position: fixed"></div>';
    const c = document.getElementById('c')!;
    const mark = document.querySelector('[data-palinurus="highlight"]') as HTMLElement;
    box(c, 10, 10, 60, 20);
    register(c);
    preparePixelCheck(1, false, false);
    expect(mark.style.visibility).toBe('hidden');
    endPixelCheck();
    expect(mark.getAttribute('style')).toBe('position: fixed');
  });

  it('a second prepare puts back what an interrupted check left hidden', () => {
    document.body.innerHTML = '<input id="c" style="color: blue">';
    const c = document.getElementById('c')!;
    box(c, 10, 10, 60, 20);
    register(c);
    preparePixelCheck(1, false, false);
    hidePixelSet(true);
    expect(c.style.visibility).toBe('hidden');
    preparePixelCheck(1, false, false);
    expect(c.getAttribute('style')).toBe('color: blue');
  });

  it('hides only the drawn sibling for scope "drawn", and a text field\'s label stays out of "frame"', () => {
    document.body.innerHTML = '<label id="l" for="c">Name</label><div id="f"><input id="c" type="text"><span id="s"></span></div>';
    const [l, f, c, s] = ['l', 'f', 'c', 's'].map((id) => document.getElementById(id)!);
    box(l, 10, 10, 40, 16);
    box(f, 60, 8, 120, 30);
    box(c, 64, 12, 100, 22);
    box(s, 64, 12, 100, 22);
    c.style.opacity = '0.01';
    register(c);
    const p = preparePixelCheck(1, false, false);
    expect(p).toMatchObject({ mode: 'probe', frame: true, drawn: true });
    hidePixelSet(true, 'drawn');
    expect(s.style.visibility).toBe('hidden');
    expect(c.style.visibility).toBe('');
    hidePixelSet(false);
    hidePixelSet(true, 'frame');
    expect([f, c, s].map((e) => e.style.visibility)).toEqual(['hidden', 'hidden', 'hidden']);
    expect(l.style.visibility).toBe('');
  });
});

describe('field frame', () => {
  const frameDom = (extra = '') => {
    document.body.innerHTML = `<div id="outer"><div id="f"><input id="c" type="checkbox" style="opacity: 0">${extra}</div></div>`;
    const [outer, f, c] = ['outer', 'f', 'c'].map((id) => document.getElementById(id)!);
    box(outer, 0, 0, 300, 100);
    box(f, 10, 10, 100, 32);
    box(c, 12, 12, 4, 28);
    register(c);
    return { outer, f, c };
  };

  it('is the largest ancestor within a small multiple of the control that holds it alone, and the region covers it', () => {
    const { outer, f } = frameDom();
    const p = preparePixelCheck(1, false, false);
    expect(p.frame).toBe(true);
    // 100x32 is within the floor; the 300x100 outer one is 30000 > 12000.
    expect(p.region).toEqual({ x: 6, y: 6, width: 108, height: 40 });
    hidePixelSet(true, 'frame');
    expect(f.style.visibility).toBe('hidden');
    expect(outer.style.visibility).toBe('');
  });

  it('is not offered when the ancestor holds another control', () => {
    frameDom('<input id="other" type="text">');
    const other = document.getElementById('other')!;
    box(other, 50, 12, 40, 20);
    expect(preparePixelCheck(1, false, false).frame).toBe(false);
  });

  it('is not offered when the ancestor is far bigger than the control', () => {
    const { f } = frameDom();
    box(f, 0, 0, 600, 200);
    expect(preparePixelCheck(1, false, false).frame).toBe(false);
  });
});

describe('probePixelValue', () => {
  function field(type = 'text', value = 'keep me') {
    document.body.innerHTML = `<input id="c" type="${type}" value="${value}">`;
    const c = document.getElementById('c') as HTMLInputElement;
    box(c, 10, 10, 100, 20);
    register(c);
    return c;
  }
  const events = (el: Element) => {
    const seen: string[] = [];
    for (const t of ['input', 'change', 'keydown', 'keyup', 'focus', 'blur', 'select']) el.addEventListener(t, () => seen.push(t));
    return seen;
  };

  it('puts a probe text in without any event, and gives back the exact value', async () => {
    const c = field();
    c.setSelectionRange(7, 7);
    const seen = events(c);
    expect(preparePixelCheck(1, false, false).mode).toBe('probe');
    await probePixelValue(true);
    expect(c.value).toMatch(/^WWWW8888/);
    probePixelValue(false);
    expect(c.value).toBe('keep me');
    expect([c.selectionStart, c.selectionEnd]).toEqual([7, 7]);
    expect(seen).toEqual([]);
  });

  it('gives back a selection the person made (only a select event may follow, no input or change)', async () => {
    const c = field();
    c.setSelectionRange(2, 5, 'backward');
    const seen = events(c);
    preparePixelCheck(1, false, false);
    await probePixelValue(true);
    probePixelValue(false);
    expect(c.value).toBe('keep me');
    expect([c.selectionStart, c.selectionEnd, c.selectionDirection]).toEqual([2, 5, 'backward']);
    expect(seen.filter((e) => e !== 'select')).toEqual([]);
  });

  it('goes through the native setter, so a page-defined value property sees nothing', async () => {
    const c = field();
    const spy: string[] = [];
    Object.defineProperty(c, 'value', { get: () => HTMLInputElement.prototype.hasOwnProperty('value') ? '' : '', set: (v) => spy.push(v), configurable: true });
    preparePixelCheck(1, false, false);
    await probePixelValue(true);
    probePixelValue(false);
    expect(spy).toEqual([]);
  });

  it('works for a textarea and uses digits for a number field', async () => {
    document.body.innerHTML = '<textarea id="t">hello</textarea><input id="n" type="number" value="7">';
    const [t, n] = [document.getElementById('t') as HTMLTextAreaElement, document.getElementById('n') as HTMLInputElement];
    box(t, 10, 10, 100, 40);
    box(n, 10, 60, 100, 20);
    register(t, n);
    preparePixelCheck(1, false, false);
    await probePixelValue(true);
    expect(t.value).toMatch(/^WWWW/);
    probePixelValue(false);
    expect(t.value).toBe('hello');
    preparePixelCheck(2, false, false);
    await probePixelValue(true);
    expect(n.value).toBe('8888888888');
    probePixelValue(false);
    expect(n.value).toBe('7');
  });

  it('is restored by endPixelCheck when the check stops halfway, and a checkbox is not probed', async () => {
    const c = field('text', 'abc');
    preparePixelCheck(1, false, false);
    await probePixelValue(true);
    endPixelCheck();
    expect(c.value).toBe('abc');
    document.body.innerHTML = '<input id="k" type="checkbox">';
    const k = document.getElementById('k')!;
    box(k, 10, 10, 14, 14);
    register(k);
    expect(preparePixelCheck(1, false, false).mode).toBe('hide');
  });
});

describe('applied or not, and the marker', () => {
  const host = () => document.querySelector('[data-palinurus="canary"]');

  it('shows a marker with every change (in a closed shadow root) and takes it away with the change', async () => {
    document.body.innerHTML = '<input id="c" type="checkbox">';
    const c = document.getElementById('c')!;
    box(c, 20, 30, 14, 14);
    register(c);
    const p = preparePixelCheck(1, false, false);
    expect(p.canary).toBe(6);
    expect(host()).toBeNull();
    expect(await hidePixelSet(true)).toBe(true);
    const h = host() as HTMLElement;
    expect(h.style.left).toBe('16px');
    expect(h.style.top).toBe('26px');
    expect(h.shadowRoot).toBeNull();
    hidePixelSet(false);
    expect(host()).toBeNull();
    await hidePixelSet(true);
    endPixelCheck();
    expect(host()).toBeNull();
  });

  it('does not apply, and shows no marker, when the control has moved since the region was worked out', () => {
    document.body.innerHTML = '<input id="c" type="checkbox">';
    const c = document.getElementById('c')!;
    box(c, 20, 30, 14, 14);
    register(c);
    preparePixelCheck(1, false, false);
    box(c, 20, 173, 14, 14);
    expect(hidePixelSet(true)).toBe(false);
    expect(c.getAttribute('style')).toBeNull();
    expect(host()).toBeNull();
  });

  it('does not apply when the viewport changed size', () => {
    document.body.innerHTML = '<input id="c" type="checkbox">';
    const c = document.getElementById('c')!;
    box(c, 20, 30, 14, 14);
    register(c);
    preparePixelCheck(1, false, false);
    Object.defineProperty(window, 'innerHeight', { value: 157, configurable: true });
    expect(hidePixelSet(true)).toBe(false);
  });

  it('a probe that moved, or that the page refused (value property taken over), is not applied', () => {
    document.body.innerHTML = '<input id="c" type="text" value="keep">';
    const c = document.getElementById('c') as HTMLInputElement;
    box(c, 20, 30, 100, 20);
    register(c);
    preparePixelCheck(1, false, false);
    box(c, 20, 80, 100, 20);
    expect(probePixelValue(true)).toBe(false);
    expect(c.value).toBe('keep');
    box(c, 20, 30, 100, 20);
    // The page took the property over on the element: the native setter cannot be seen to work.
    Object.defineProperty(c, 'value', { get: () => 'keep', set: () => {}, configurable: true });
    expect(probePixelValue(true)).toBe(false);
    expect(host()).toBeNull();
  });
});
