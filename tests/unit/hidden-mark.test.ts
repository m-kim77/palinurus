// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIDDEN_MARK_MS, markHiddenItems } from '../../src/lib/browser/injected-hidden-mark';
import { domSnapshot } from '../../src/lib/browser/injected-snapshot';

const rectOf = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });
const marks = () => document.querySelectorAll('[data-palinurus="highlight"]');
const shadow = () => (window as any).__bpHiddenMark.shadow as ShadowRoot;

beforeEach(() => {
  marks().forEach((m) => m.remove());
  document.body.innerHTML = '<input type="checkbox" id="c" name="bonus" value="Y"><button>Join</button>';
  delete (window as any).__bp;
  delete (window as any).__bpHiddenMark;
  window.scrollTo = vi.fn() as never;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('markHiddenItems', () => {
  it('draws a numbered outline of at least 44x44 centered on a 1px element', () => {
    const out = markHiddenItems([{ n: 1, rect: rectOf(100, 200, 1, 1) }, { n: 2, rect: rectOf(300, 400, 80, 60) }]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ n: 1, width: 44, height: 44 });
    expect(out[0].left + out[0].width / 2).toBeCloseTo(100.5);
    expect(out[0].top + out[0].height / 2).toBeCloseTo(200.5);
    expect(out[1].width).toBeGreaterThanOrEqual(80);
    expect(marks().length).toBeGreaterThan(0);
    const text = shadow().textContent ?? '';
    expect(text).toContain('1');
    expect(text).toContain('2');
    const style = (marks()[0] as HTMLElement).style;
    expect(style.pointerEvents).toBe('none');
    expect(Number(style.zIndex)).toBeGreaterThanOrEqual(2147483000);
  });

  it('scrolls the first one to the middle of the viewport', () => {
    markHiddenItems([{ n: 3, rect: rectOf(100, 2000, 1, 1) }]);
    const arg = (window.scrollTo as any).mock.calls[0][0];
    expect(arg.top).toBeCloseTo(2000.5 - window.innerHeight / 2);
  });

  it('changes nothing on the page element: no attribute, checked state, focus or click', () => {
    const box = document.querySelector('#c') as HTMLInputElement;
    const clicked = vi.fn();
    box.addEventListener('click', clicked);
    const before = box.outerHTML;
    markHiddenItems([{ n: 1, rect: rectOf(1, 1, 1, 1) }]);
    expect(box.outerHTML).toBe(before);
    expect(box.checked).toBe(false);
    expect(document.activeElement).not.toBe(box);
    expect(clicked).not.toHaveBeenCalled();
  });

  it('replaces its markers when called again and removes itself after the time is up', () => {
    markHiddenItems([{ n: 1, rect: rectOf(1, 1, 1, 1) }]);
    const first = marks()[0];
    markHiddenItems([{ n: 2, rect: rectOf(5, 5, 1, 1) }]);
    expect(first.isConnected).toBe(false);
    expect(document.querySelectorAll('body > [data-palinurus], html > [data-palinurus]')).toHaveLength(1);
    vi.advanceTimersByTime(HIDDEN_MARK_MS - 1);
    expect(marks().length).toBeGreaterThan(0);
    vi.advanceTimersByTime(2);
    expect(marks()).toHaveLength(0);
  });

  it('prefers the element’s own place when its ref still points at the same hidden control', () => {
    const box = document.querySelector('#c') as HTMLElement;
    box.getBoundingClientRect = () => ({ left: 40, top: 50, width: 1, height: 1, right: 41, bottom: 51, x: 40, y: 50, toJSON: () => ({}) }) as DOMRect;
    (window as any).__bp = { refs: [new WeakRef(box)], meta: [{ role: 'checkbox', concealed: true }] };
    const [out] = markHiddenItems([{ n: 1, ref: 1, role: 'checkbox', rect: rectOf(999, 999, 1, 1) }]);
    expect(out).toMatchObject({ located: 'ref' });
    expect(out.left + out.width / 2).toBeCloseTo(40.5);
  });

  it('falls back to the stored rect when the ref is gone or is no longer that hidden control', () => {
    const [gone] = markHiddenItems([{ n: 1, ref: 7, role: 'checkbox', rect: rectOf(10, 10, 1, 1) }]);
    expect(gone.located).toBe('rect');
    const button = document.querySelector('button') as HTMLElement;
    (window as any).__bp = { refs: [new WeakRef(button)], meta: [{ role: 'button' }] };
    const [other] = markHiddenItems([{ n: 1, ref: 1, role: 'checkbox', rect: rectOf(10, 10, 1, 1) }]);
    expect(other.located).toBe('rect');
  });

  it('never shows up in a snapshot: not as an element, not in the text', () => {
    markHiddenItems([{ n: 1, rect: rectOf(5, 5, 1, 1) }]);
    const s = domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 2000 });
    expect(JSON.stringify(s)).not.toContain('highlight');
    expect(s.text).not.toMatch(/\b1\b/);
    expect(document.documentElement.textContent).not.toContain('1');
  });
});
