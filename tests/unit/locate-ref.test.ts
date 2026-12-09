// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { locateRef } from '../../src/lib/browser/injected';

type Box = { left: number; top: number; width: number; height: number };

function setBox(el: Element, box: Box) {
  const rect = { ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => ({}) };
  (el as HTMLElement).getBoundingClientRect = () => rect as DOMRect;
  (el as HTMLElement).scrollIntoView = () => {};
}

function register(el: Element) {
  (window as any).__bp = { refs: [new WeakRef(el)], meta: [] };
}

describe('locateRef on checkboxes and radios', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('aims at the label when the real input has no size', () => {
    document.body.innerHTML = '<input id="a" type="checkbox"><label for="a">option</label>';
    const input = document.getElementById('a')!;
    const label = document.querySelector('label')!;
    setBox(input, { left: 0, top: 0, width: 0, height: 0 });
    setBox(label, { left: 100, top: 200, width: 200, height: 40 });
    register(input);

    const p = locateRef(1, false);

    expect(p.ok).toBe(true);
    expect(p.tag).toBe('label');
    expect(p.x).toBe(200);
    expect(p.y).toBe(220);
  });

  it('aims at the wrapping label when the input is parked off-screen', () => {
    document.body.innerHTML = '<label id="w"><input id="a" type="radio"><span>option</span></label>';
    const input = document.getElementById('a')!;
    const wrapper = document.getElementById('w')!;
    setBox(input, { left: -9999, top: 50, width: 24, height: 24 });
    setBox(wrapper, { left: 40, top: 100, width: 300, height: 48 });
    register(input);

    const p = locateRef(1, false);

    expect(p.tag).toBe('label');
    expect(p.x).toBe(190);
    expect(p.y).toBe(120);
  });

  it('uses a wrapper that holds only this input when there is no label', () => {
    document.body.innerHTML = '<div id="w"><input id="a" type="checkbox"></div>';
    const input = document.getElementById('a')!;
    setBox(input, { left: 0, top: 0, width: 1, height: 1 });
    setBox(document.getElementById('w')!, { left: 10, top: 300, width: 100, height: 40 });
    register(input);

    const p = locateRef(1, false);

    expect(p.tag).toBe('div');
    expect(p.x).toBe(60);
  });

  it('keeps clicking the input itself when it is visible', () => {
    document.body.innerHTML = '<input id="a" type="checkbox"><label for="a">option</label>';
    const input = document.getElementById('a')!;
    setBox(input, { left: 20, top: 100, width: 20, height: 20 });
    setBox(document.querySelector('label')!, { left: 50, top: 100, width: 200, height: 20 });
    register(input);

    const p = locateRef(1, false);

    expect(p.tag).toBe('input');
    expect(p.x).toBe(30);
    expect(p.y).toBe(110);
  });

  it('does not borrow a wrapper that holds other options', () => {
    document.body.innerHTML = '<div id="w"><input id="a" type="radio"><input id="b" type="radio"></div>';
    const input = document.getElementById('a')!;
    setBox(input, { left: 0, top: 0, width: 0, height: 0 });
    setBox(document.getElementById('w')!, { left: 0, top: 0, width: 500, height: 500 });
    register(input);

    const p = locateRef(1, false);

    expect(p.tag).toBe('input');
  });

  it('leaves text inputs alone even when they are tiny', () => {
    document.body.innerHTML = '<label id="w"><input id="a" type="text"></label>';
    const input = document.getElementById('a')!;
    setBox(input, { left: 5, top: 5, width: 2, height: 2 });
    setBox(document.getElementById('w')!, { left: 0, top: 0, width: 300, height: 40 });
    register(input);

    const p = locateRef(1, false);

    expect(p.tag).toBe('input');
  });
});
