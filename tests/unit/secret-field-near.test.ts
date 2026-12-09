// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { secretFieldNear } from '../../src/lib/browser/injected';

/** Registers elements as snapshot refs, the way a page snapshot does; returns the ref of each id. */
function refs(...ids: string[]): number[] {
  (window as unknown as { __bp: unknown }).__bp = { refs: ids.map((id) => new WeakRef(document.getElementById(id) as Element)) };
  return ids.map((_, i) => i + 1);
}

describe('secretFieldNear', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  test('is true for the submit button of a form that holds a password or payment field, filled or not', () => {
    document.body.innerHTML = `
      <form><input type="password"><button id="login">Send</button></form>
      <form><input autocomplete="cc-number"><button id="pay">Send</button></form>
      <form><input name="cardNumber"><button id="card">Send</button></form>
      <form><input placeholder="카드번호"><button id="kr">전송</button></form>
      <form><input autocomplete="one-time-code"><button id="otp">Send</button></form>`;
    for (const ref of refs('login', 'pay', 'card', 'kr', 'otp')) expect(secretFieldNear(ref), String(ref)).toBe(true);
  });

  test('is false for a form of ordinary fields, and for a button outside the form that holds the password', () => {
    document.body.innerHTML = `
      <form><input type="password" value="x"><button>Log in</button></form>
      <form><input name="title"><textarea name="body"></textarea><button id="publish">Send</button></form>`;
    expect(secretFieldNear(refs('publish')[0])).toBe(false);
  });

  test('outside any form, counts a password or payment field only once something is typed in it', () => {
    document.body.innerHTML = '<input id="pw" type="password"><button id="send">Send</button>';
    const [send] = refs('send');
    expect(secretFieldNear(send)).toBe(false);
    (document.getElementById('pw') as HTMLInputElement).value = 'hunter2';
    expect(secretFieldNear(send)).toBe(true);
  });

  test('counts a payment provider\'s card frame on the page, whose fields cannot be read', () => {
    document.body.innerHTML = '<iframe src="https://js.stripe.com/v3/elements-inner-card.html"></iframe><button id="save">Submit</button>';
    expect(secretFieldNear(refs('save')[0])).toBe(true);
    document.body.innerHTML = '<iframe title="결제 카드 입력" src="https://pay.example.com/x"></iframe><button id="save">Submit</button>';
    expect(secretFieldNear(refs('save')[0])).toBe(true);
    document.body.innerHTML = '<iframe src="https://www.youtube.com/embed/x" title="video"></iframe><button id="send">Send</button>';
    expect(secretFieldNear(refs('send')[0])).toBe(false);
  });

  test('finds a filled password field inside a component\'s shadow root', () => {
    document.body.innerHTML = '<div id="host"></div><button id="send">Send</button>';
    const root = (document.getElementById('host') as HTMLElement).attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="password">';
    const [send] = refs('send');
    expect(secretFieldNear(send)).toBe(false);
    (root.querySelector('input') as HTMLInputElement).value = 'hunter2';
    expect(secretFieldNear(send)).toBe(true);
  });

  test('is true when the control itself is such a field, and judges the focused element when no ref is given', () => {
    document.body.innerHTML = '<form><input id="pw" type="password"><button>Send</button></form><input id="q" name="q">';
    expect(secretFieldNear(refs('pw')[0])).toBe(true);
    (document.getElementById('pw') as HTMLElement).focus();
    expect(secretFieldNear(0)).toBe(true);
    (document.getElementById('q') as HTMLElement).focus();
    expect(secretFieldNear(0)).toBe(false);
  });
});
