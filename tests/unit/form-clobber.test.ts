// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { formSubmitLabel, navTargetOf } from '../../src/lib/browser/injected';

/**
 * A form whose inputs are named like the form's own properties (Naver's login form has
 * <input id="id" name="id">): `form.id` and `form.action` then return those inputs, not strings.
 */
const LOGIN = `
  <form id="frmNIDLogin" action="/nidlogin.login">
    <input id="id" name="id" type="text">
    <input id="pw" name="pw" type="password">
    <input name="action" type="hidden" value="x">
    <button type="submit" id="go">로그인</button>
  </form>`;

function refTo(selector: string): number {
  const el = document.querySelector(selector)!;
  (window as unknown as { __bp: { refs: WeakRef<Element>[] } }).__bp = { refs: [new WeakRef(el)] };
  return 1;
}

beforeEach(() => {
  document.body.innerHTML = LOGIN;
  // What a browser does for named form controls; happy-dom may not, so the test states it outright.
  const form = document.querySelector('form')!;
  Object.defineProperty(form, 'id', { configurable: true, get: () => document.querySelector('#id') });
  Object.defineProperty(form, 'action', { configurable: true, get: () => document.querySelector('[name=action]') });
});

describe('forms whose inputs shadow the form properties', () => {
  it('names what Enter in the id field would submit, without throwing', () => {
    const label = formSubmitLabel(refTo('#id'));

    expect(label).toContain('로그인');
    expect(label).toContain('frmNIDLogin');
  });

  it('reads where the submit button posts from the action attribute', () => {
    expect(navTargetOf(refTo('#go'))).toMatch(/\/nidlogin\.login$/);
  });
});
