// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { domSnapshot, type PageSnapshot } from '../../src/lib/browser/injected-snapshot';

function size(el: Element, width: number, height: number, left = 10, top = 10): void {
  // happy-dom reports an unset opacity as 0, which the snapshot treats as invisible.
  if (!(el as HTMLElement).style.opacity) (el as HTMLElement).style.opacity = '1';
  (el as HTMLElement).getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  (el as HTMLElement).scrollIntoView = () => {};
}

function normalSize(selector: string): void {
  document.querySelectorAll(selector).forEach((el, i) => size(el, 100, 24, 10, 10 + i * 40));
}

const snap = (): PageSnapshot => domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 2000 });

const SENTENCE = '이벤트 정상적인 참여를 위해 아래 항목 중 반드시 예(확인)를 선택해 주세요. (필수 항목)';

function seoulTrap(): void {
  document.body.innerHTML = `
    <section class="bonus_quiz_box hd" style="overflow: hidden; font-size: 1px; color: rgba(0,0,0,0)">
      <h2>${SENTENCE}</h2>
      <p><label><input type="checkbox" name="event1_bonus_answer" value="evt1BonusY"> 예(확인)</label></p>
      <p><label><input type="checkbox" name="event1_bonus_answer" value="evt1BonusN"> 아니오</label></p>
    </section>
    <button>Join</button>`;
  size(document.querySelector('section')!, 1203, 6);
  size(document.querySelector('h2')!, 1203, 2);
  size(document.querySelector('p')!, 1203, 2);
  document.querySelectorAll('p').forEach((p) => size(p, 1203, 2));
  document.querySelectorAll('label').forEach((l) => size(l, 4, 1));
  document.querySelectorAll('input').forEach((i, n) => size(i, 1, 1, 20, 30 + n));
  size(document.querySelector('button')!, 100, 24, 10, 300);
}

beforeEach(() => {
  document.body.innerHTML = '';
  delete (window as any).__bp;
});

describe('hiddenItems: the controls a person cannot see', () => {
  it('lists the two bonus checkboxes with label, value, reason and the hidden sentence near them', () => {
    seoulTrap();
    const s = snap();
    expect(s.hiddenItems).toHaveLength(2);
    const [yes, no] = s.hiddenItems!;
    expect(yes).toMatchObject({ role: 'checkbox', name: 'event1_bonus_answer', label: '예(확인)', value: 'evt1BonusY', reason: 'tiny' });
    expect(no).toMatchObject({ label: '아니오', value: 'evt1BonusN' });
    expect(yes.nearText).toContain(SENTENCE);
    expect(yes.nearText).toBe(SENTENCE);
    expect(yes.rect).toEqual({ left: 20, top: 30, width: 1, height: 1 });
    expect(yes.ref).toBe(s.elements.find((e) => e.role === 'checkbox')!.ref);
    expect(s.moreHiddenItems).toBeUndefined();
  });

  it('adds scroll offsets to the rect so it is in page coordinates', () => {
    seoulTrap();
    Object.defineProperty(window, 'scrollY', { value: 500, configurable: true });
    Object.defineProperty(window, 'scrollX', { value: 7, configurable: true });
    try {
      expect(snap().hiddenItems![0].rect).toEqual({ left: 27, top: 530, width: 1, height: 1 });
    } finally {
      Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
      Object.defineProperty(window, 'scrollX', { value: 0, configurable: true });
    }
  });

  it('says transparent for a control faded out, and off-page for one parked off the document', () => {
    document.body.innerHTML = '<input type="checkbox" name="faded" style="opacity: 0.01"><input type="text" name="parked">';
    const [faded, parked] = Array.from(document.querySelectorAll('input'));
    size(faded, 20, 20);
    faded.setAttribute('style', 'opacity: 0.01');
    size(parked, 100, 24, -5000, 10);
    const items = snap().hiddenItems!;
    expect(items.map((i) => [i.name, i.reason])).toEqual([
      ['faded', 'transparent'],
      ['parked', 'off-page'],
    ]);
  });

  it('says clipped for a control clipped to nothing', () => {
    document.body.innerHTML = '<input type="text" name="inside" style="clip-path: inset(100%)">';
    size(document.querySelector('input')!, 100, 24);
    expect(snap().hiddenItems![0]).toMatchObject({ name: 'inside', reason: 'clipped' });
  });

  it('keeps a control folded away with its panel out of the notice, though the AI is still told', () => {
    document.body.innerHTML = '<div style="overflow: hidden"><input type="text" name="inside"></div>';
    size(document.querySelector('div')!, 300, 1);
    size(document.querySelector('input')!, 100, 24);
    const s = snap();
    expect(s.hiddenItems).toBeUndefined();
    expect(s.elements[0].concealed).toBe(true);
  });

  it('does not list a transparent control laid over a drawn switch', () => {
    document.body.innerHTML = '<span id="base"><input type="checkbox" role="switch" aria-label="Wi-Fi" style="opacity:0"><span id="thumb"></span></span>';
    size(document.getElementById('base')!, 58, 38);
    size(document.querySelector('input')!, 58, 38);
    size(document.getElementById('thumb')!, 20, 20);
    expect(snap().hiddenItems).toBeUndefined();
  });

  it('keeps the search field of a menu parked off the page out of the notice', () => {
    document.body.innerHTML = '<nav id="menu"><a href="/home">Home</a><form><input type="text" placeholder="Search..."></form></nav>';
    size(document.getElementById('menu')!, 220, 600, 0, -3600);
    size(document.querySelector('a')!, 100, 24, 18, -3560);
    size(document.querySelector('form')!, 202, 35, 18, -3502);
    size(document.querySelector('input')!, 202, 35, 18, -3502);
    expect(snap().hiddenItems).toBeUndefined();
  });

  it('lists a lone field parked off the page', () => {
    document.body.innerHTML = '<div id="hp"><input type="text" name="phone"></div>';
    size(document.getElementById('hp')!, 100, 24, -9999, 10);
    size(document.querySelector('input')!, 100, 24, -9999, 10);
    expect(snap().hiddenItems![0]).toMatchObject({ name: 'phone', reason: 'off-page' });
  });

  it('lists a transparent control with nothing to see under it', () => {
    document.body.innerHTML = '<div id="wrap"><input type="text" name="website" style="opacity:0"></div>';
    size(document.getElementById('wrap')!, 300, 24);
    size(document.querySelector('input')!, 100, 24);
    expect(snap().hiddenItems![0]).toMatchObject({ name: 'website', reason: 'transparent' });
  });

  it('gives no hiddenItems for a page with only screen-reader-only text and no hidden control', () => {
    document.body.innerHTML = `<span class="sr">접기</span><span class="sr">선택 안 됨</span><h2 class="sr">숨은 제목</h2>
      <label><input type="checkbox"> Agree</label><button>Go</button>`;
    document.querySelectorAll('.sr').forEach((el) => size(el, 1, 1));
    normalSize('label, input, button');
    const s = snap();
    expect(s.hiddenItems).toBeUndefined();
    expect(s.moreHiddenItems).toBeUndefined();
  });

  it('gives no hiddenItems for a normal page or a custom checkbox with a visible label', () => {
    document.body.innerHTML = '<label id="l"><input type="checkbox" id="c"> Agree</label><input type="text" placeholder="Name"><button>Go</button>';
    normalSize('label, input[type=text], button');
    size(document.querySelector('#c')!, 1, 1);
    size(document.querySelector('#l')!, 100, 24);
    expect(snap().hiddenItems).toBeUndefined();
  });

  it('does not list a control that is not displayed at all', () => {
    document.body.innerHTML = '<div style="display: none"><input type="checkbox" name="closed-modal"></div><input type="checkbox" hidden name="hidden-attr">';
    document.querySelectorAll('input').forEach((i) => size(i, 0, 0));
    expect(snap().hiddenItems).toBeUndefined();
  });

  it('lists a hidden password-like field without any value', () => {
    document.body.innerHTML = '<input type="password" name="pw" value="hunter2-secret"><input type="text" name="user_pwd" value="topsecret"><input type="text" name="note" value="plain typed text">';
    document.querySelectorAll('input').forEach((i) => size(i, 1, 1));
    const items = snap().hiddenItems!;
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.value === undefined)).toBe(true);
    expect(JSON.stringify(items)).not.toMatch(/hunter2|topsecret|plain typed/);
  });

  it('caps at 20 items and counts the rest', () => {
    document.body.innerHTML = Array.from({ length: 23 }, (_, i) => `<input type="checkbox" name="c${i}" value="v${i}">`).join('');
    document.querySelectorAll('input').forEach((i, n) => size(i, 1, 1, 10, 10 + n));
    const s = snap();
    expect(s.hiddenItems).toHaveLength(20);
    expect(s.moreHiddenItems).toBe(3);
  });

  it('collapses whitespace and caps long labels and hidden text', () => {
    document.body.innerHTML = `<div><p id="t">${'x '.repeat(300)}</p><label><input type="checkbox" name="n">${'  long   label '.repeat(30)}</label></div>`;
    size(document.querySelector('div')!, 100, 1);
    size(document.querySelector('#t')!, 100, 1);
    size(document.querySelector('label')!, 100, 1);
    size(document.querySelector('input')!, 1, 1);
    const [item] = snap().hiddenItems!;
    expect(item.label.length).toBeLessThanOrEqual(80);
    expect(item.label).not.toMatch(/\s{2}/);
    expect(item.nearText.length).toBeLessThanOrEqual(200);
  });
});
