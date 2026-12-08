// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { domSnapshot } from '../../src/lib/browser/injected-snapshot';
import type { ElementMeta } from '../../src/lib/browser/injected';

function layOut(els: HTMLElement[]): void {
  els.forEach((el, i) => {
    const top = 10 + i * 40;
    el.scrollIntoView = () => {};
    el.getBoundingClientRect = () => ({ left: 10, top, width: 100, height: 24, right: 110, bottom: top + 24, x: 10, y: top, toJSON: () => ({}) }) as DOMRect;
  });
  document.elementFromPoint = (_x: number, y: number) => els.find((el) => {
    const r = el.getBoundingClientRect();
    return y >= r.top && y <= r.bottom;
  }) ?? null;
}

function metaByName(): Map<string, ElementMeta[]> {
  const meta: ElementMeta[] = (window as any).__bp.meta;
  const byName = new Map<string, ElementMeta[]>();
  for (const m of meta) byName.set(m.name, [...(byName.get(m.name) ?? []), m]);
  return byName;
}

describe('domSnapshot element positions', () => {
  it('numbers only same-looking elements, so a unique one exports without .nth(0)', () => {
    document.body.innerHTML = `
      <button style="opacity: 1">Save draft</button>
      <button data-testid="add" style="opacity: 1">Add to cart</button>
      <button data-testid="add" style="opacity: 1">Add to cart</button>
    `;
    layOut(Array.from(document.querySelectorAll('button')));

    domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 1000 });

    const byName = metaByName();
    const [save] = byName.get('Save draft')!;
    expect(save.nth).toBeUndefined();
    expect(save.hintNth).toBeUndefined();
    expect(byName.get('Add to cart')!.map((m) => [m.nth, m.hintNth])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });
});
