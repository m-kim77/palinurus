// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { domSnapshot } from '../../src/lib/browser/injected-snapshot';
import { findElements } from '../../src/lib/browser/injected';

const CANARY = 'cnryL9kJ8hG7fD6s';
const opts = { maxElements: 50, maxOffscreen: 50, maxText: 2000 };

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

function field(html: string): HTMLInputElement {
  document.body.innerHTML = html;
  const input = document.querySelector('input')!;
  layOut([input]);
  return input;
}

describe('a password field switched to text', () => {
  it('stays masked once a snapshot saw it as a password', () => {
    const input = field(`<input style="opacity: 1" type="password" id="f1" aria-label="Field one">`);
    input.value = CANARY;
    domSnapshot(opts);
    input.type = 'text';
    const snap = domSnapshot(opts);
    expect(JSON.stringify(snap)).not.toContain(CANARY);
  });

  it('is masked by its name or autocomplete even when never seen as a password', () => {
    for (const html of ['<input style="opacity: 1" type="text" name="password" aria-label="A">', '<input style="opacity: 1" type="text" autocomplete="current-password" aria-label="B">', '<input style="opacity: 1" type="text" id="user_pwd" aria-label="C">']) {
      const input = field(html);
      input.value = CANARY;
      expect(JSON.stringify(domSnapshot(opts))).not.toContain(CANARY);
    }
  });

  it('is not searched by its value', () => {
    const input = field('<input style="opacity: 1" type="text" name="password" aria-label="Secret box">');
    input.value = CANARY;
    domSnapshot(opts);
    expect(findElements(CANARY.slice(0, 8))).toEqual([]);
  });

  it('a link is not found by a hidden value in its address', () => {
    document.body.innerHTML = `<a style="opacity: 1" href="https://shop.test/cb?access_token=${CANARY}">Continue</a>`;
    layOut([document.querySelector('a')!]);
    domSnapshot(opts);
    expect(findElements(CANARY.slice(0, 8))).toEqual([]);
  });
});
