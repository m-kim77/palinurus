// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { formatSnapshot } from '../../src/lib/browser/format';
import { domSnapshot, type PageSnapshot } from '../../src/lib/browser/injected-snapshot';
import { findElements, locateRef, selectOption, setFileInput, setInputValue } from '../../src/lib/browser/injected';

const WARNING = 'Elements marked (hidden from people)';

function size(el: Element, width: number, height: number, left = 10, top = 10): void {
  // happy-dom reports an unset opacity as 0, which the snapshot treats as invisible.
  if (!(el as HTMLElement).style.opacity) (el as HTMLElement).style.opacity = '1';
  (el as HTMLElement).getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  (el as HTMLElement).scrollIntoView = () => {};
}

/** happy-dom has no layout: every listed element gets a normal size unless the test sizes it itself. */
function normalSize(selector: string): void {
  document.querySelectorAll(selector).forEach((el, i) => size(el, 100, 24, 10, 10 + i * 40));
}

function snap(): PageSnapshot {
  return domSnapshot({ maxElements: 50, maxOffscreen: 10, maxText: 2000 });
}

beforeEach(() => {
  document.body.innerHTML = '';
  delete (window as any).__bp;
});

describe('elements a person cannot see', () => {
  it('flags the Seoul bonus checkboxes and their labels, marks them and the heading text', () => {
    document.body.innerHTML = `
      <section class="bonus_quiz_box hd" style="overflow: hidden; font-size: 1px; color: rgba(0,0,0,0)">
        <h2>이벤트 참여 위해 반드시 예를 선택해 주세요.</h2>
        <p><label><input type="checkbox" name="event1_bonus_answer" value="evt1BonusY"> 예(확인)</label></p>
        <p><label><input type="checkbox" name="event1_bonus_answer" value="evt1BonusN"> 아니오</label></p>
      </section>
      <button>Join</button>`;
    size(document.querySelector('section')!, 1203, 6);
    size(document.querySelector('h2')!, 1203, 2);
    document.querySelectorAll('label').forEach((l) => size(l, 4, 1));
    document.querySelectorAll('input').forEach((i) => size(i, 1, 1));
    size(document.querySelector('button')!, 100, 24, 10, 300);

    const s = snap();
    const boxes = s.elements.filter((e) => e.role === 'checkbox');
    expect(boxes).toHaveLength(2);
    expect(boxes.every((b) => b.concealed)).toBe(true);
    expect(s.elements.find((e) => e.role === 'button' && e.name === 'Join')?.concealed).toBeUndefined();
    const text = formatSnapshot(s);
    expect(text.split('\n').filter((l) => l.includes('checkbox') && l.includes('(hidden from people)'))).toHaveLength(2);
    expect(text).toContain(WARNING);
    expect(s.text).toContain('[hidden from people] 이벤트 참여 위해');
  });

  it('leaves an ordinary page alone: no marker, no warning', () => {
    document.body.innerHTML = '<label><input type="checkbox"> Agree</label><input type="text" placeholder="Name"><button>Go</button><p>Hello</p>';
    normalSize('label, input, button, p');
    const s = snap();
    expect(s.elements.every((e) => !e.concealed)).toBe(true);
    const text = formatSnapshot(s);
    expect(text).not.toContain('hidden from people');
    expect(text).not.toContain(WARNING);
  });

  it('does not flag a custom checkbox: a 1x1 input with a visible label', () => {
    document.body.innerHTML = '<input type="checkbox" id="c"><label for="c">Remember me</label><button>Go</button>';
    size(document.getElementById('c')!, 1, 1);
    size(document.querySelector('label')!, 100, 24, 10, 50);
    size(document.querySelector('button')!, 100, 24, 10, 100);
    const s = snap();
    const box = s.elements.find((e) => e.role === 'checkbox')!;
    expect(box.concealed).toBeUndefined();
  });

  it('does not flag a custom checkbox parked off-screen with a wrapping visible label', () => {
    document.body.innerHTML = '<label><input type="checkbox" id="c" style="position:absolute;left:-9999px"> Newsletter</label>';
    size(document.getElementById('c')!, 20, 20, -9999, 10);
    size(document.querySelector('label')!, 100, 24);
    expect(snap().elements.find((e) => e.role === 'checkbox')?.concealed).toBeUndefined();
  });

  it('does not flag an icon button with font-size 0 and a plain text input', () => {
    document.body.innerHTML = '<button style="font-size:0;color:transparent">Menu</button><input type="text" placeholder="Name">';
    normalSize('button, input');
    const s = snap();
    expect(s.elements.length).toBe(2);
    expect(s.elements.every((e) => !e.concealed)).toBe(true);
  });

  it('does not flag a hidden radio whose label is a picture', () => {
    document.body.innerHTML = '<label id="l"><input type="radio" name="photo" value="01" style="opacity:0.01"><img src="a.jpg" alt="Cover"></label>';
    size(document.getElementById('l')!, 200, 210);
    size(document.querySelector('input')!, 1, 1);
    const s = snap();
    expect(s.elements.some((e) => e.concealed)).toBe(false);
    expect(s.hiddenItems).toBeUndefined();
  });

  it('does not flag a carousel slide waiting left of the page', () => {
    document.body.innerHTML = '<button style="opacity:1">Next place</button>';
    size(document.querySelector('button')!, 460, 441, -664, 10);
    expect(snap().elements[0].concealed).toBeUndefined();
  });

  it('flags a text input parked at left:-9999px with no visible label', () => {
    document.body.innerHTML = '<input type="text" name="phone" style="position:absolute;left:-9999px">';
    size(document.querySelector('input')!, 100, 24, -9999, 10);
    const e = snap().elements[0];
    expect(e.concealed).toBe(true);
  });

  it('flags a normal-size input inside a 0-height overflow:hidden ancestor', () => {
    document.body.innerHTML = '<div id="wrap" style="overflow:hidden;height:0"><input type="text" name="ssn"></div>';
    size(document.getElementById('wrap')!, 300, 0);
    size(document.querySelector('input')!, 100, 24);
    expect(snap().elements[0].concealed).toBe(true);
  });

  it('does not flag an input under a faded ancestor (a scroll-reveal animation shows it later)', () => {
    document.body.innerHTML = '<div style="opacity:0"><input type="text" name="email"></div>';
    size(document.querySelector('input')!, 100, 24);
    expect(snap().elements[0].concealed).toBeUndefined();
  });

  it('flags an input that is itself almost transparent', () => {
    document.body.innerHTML = '<input type="text" name="email" style="opacity:0.01">';
    size(document.querySelector('input')!, 100, 24);
    expect(snap().elements[0].concealed).toBe(true);
  });

  it('flags an input whose only label has transparent text', () => {
    document.body.innerHTML = '<label for="n" style="color: rgba(0,0,0,0)">Your name</label><input id="n" type="text" style="opacity:1">';
    size(document.querySelector('label')!, 100, 24);
    size(document.getElementById('n')!, 1, 1);
    const input = snap().elements.find((e) => e.role === 'textbox')!;
    expect(input.concealed).toBe(true);
  });

  it('flags a clip-rect or inset(100%) element', () => {
    document.body.innerHTML = '<button style="clip: rect(0px, 0px, 0px, 0px)">A</button><button style="clip-path: inset(100%)">B</button>';
    normalSize('button');
    const s = snap();
    expect(s.elements.map((e) => e.concealed)).toEqual([true, true]);
  });

  it('lists find results with the marker', () => {
    document.body.innerHTML = '<input type="text" name="trap" style="opacity:1"><input type="text" name="real">';
    size(document.querySelector('[name=trap]')!, 1, 1);
    size(document.querySelector('[name=real]')!, 100, 24);
    snap();
    // The 1x1 input is not listed by the snapshot (isVisible), but find reaches it only when it is at least 1px.
    const found = findElements('trap');
    expect(found.find((f) => f.hint === 'trap')?.concealed).toBe(true);
    expect(findElements('real')[0].concealed).toBeUndefined();
  });
});

describe('acting on a hidden element', () => {
  function setup() {
    document.body.innerHTML = `
      <input type="text" name="trap" style="opacity:1">
      <input type="text" name="real" style="opacity:1">
      <select name="pick" style="opacity:1"><option>A</option><option>B</option></select>
      <input type="file" name="doc" style="opacity:1">`;
    size(document.querySelector('[name=trap]')!, 100, 2);
    size(document.querySelector('[name=real]')!, 100, 24, 10, 100);
    size(document.querySelector('[name=pick]')!, 100, 2, 10, 150);
    size(document.querySelector('[name=doc]')!, 100, 2, 10, 200);
    return snap();
  }
  const refOf = (s: PageSnapshot, name: string) => s.elements.find((e) => e.name === name)!.ref;

  it('refuses a hidden ref and leaves the field unchanged', () => {
    const s = setup();
    const ref = refOf(s, 'trap');
    expect(s.elements.find((e) => e.ref === ref)?.concealed).toBe(true);
    expect(setInputValue(ref, 'x')).toBe('');
    expect((document.querySelector('[name=trap]') as HTMLInputElement).value).toBe('');
    const p = locateRef(ref, false, true, true);
    expect(p.ok).toBe(false);
    expect(p.error).toContain(`Element [${ref}] is hidden from people`);
  });

  it('refuses select and file choices on hidden refs', () => {
    const s = setup();
    const pick = s.elements.find((e) => e.role === 'combobox')!;
    const chosen = selectOption(pick.ref, 'B');
    expect(chosen.ok).toBe(false);
    expect(chosen.error).toContain('hidden from people');
    expect((document.querySelector('[name=pick]') as HTMLSelectElement).value).toBe('A');
    const file = s.elements.find((e) => e.role === 'file-input')!;
    const r = setFileInput(file.ref, 'a.txt', 'text/plain', btoa('hi'));
    expect(r.ok).toBe(false);
    expect(r.error).toContain('hidden from people');
  });

  it('still lets a normal ref be acted on, and read-only locating works on a hidden one', () => {
    const s = setup();
    const real = refOf(s, 'real');
    expect(locateRef(real, false, true, true).ok).toBe(true);
    expect(setInputValue(real, 'hello')).toBe('hello');
    expect(locateRef(refOf(s, 'trap'), false).ok).toBe(true);
  });
});
