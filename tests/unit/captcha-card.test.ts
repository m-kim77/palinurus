// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';
import type { CaptchaProbe } from '../../src/lib/read/captcha';

// A page can dress any field up as a CAPTCHA. The notice names the real origin of the document the
// field is in, is never offered for a field that is or looks like a password, sign-in code or card
// field, and the answer goes only into the exact element of the exact document it was found on.

const calls: { target: { tabId: number; documentIds?: string[] }; func: { name: string }; args?: unknown[] }[] = [];
vi.stubGlobal('chrome', {
  debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} }, sendCommand: async () => ({}), attach: async () => {} },
  tabs: {
    onCreated: { addListener: () => {} },
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} },
    get: async (id: number) => ({ id, url: 'https://shop.example.com/', title: 'Enter your bank password here' }),
  },
  scripting: {
    executeScript: vi.fn(async (inj: (typeof calls)[number]) => {
      calls.push(inj);
      if (inj.target.documentIds && inj.target.documentIds[0] !== 'doc-1') throw new Error('No document with id');
      return [{ frameId: 0, documentId: 'doc-1', result: inj.func.name === 'captchaProbe' ? probeResult : true }];
    }),
  },
});

const { detectCaptcha } = await import('../../src/lib/read/captcha');
const { captchaAnswer, captchaProbe } = await import('../../src/lib/read/injected-captcha');
const { BrowserController } = await import('../../src/lib/browser/actions');
const { executeTool } = await import('../../src/lib/agent/tools');

setLang('en');

const empty: CaptchaProbe = { url: 'https://shop.example.com/', origin: 'https://shop.example.com', title: 'Shop', frames: [], widgets: [], cfMarkers: [], plain: [] };
const field = (over: Partial<CaptchaProbe['plain'][number]> = {}): CaptchaProbe['plain'][number] => ({ token: 'tok-1', name: 'captcha', id: '', label: 'CAPTCHA', placeholder: '', imageNear: true, visible: true, secretLike: false, ...over });
let probeResult: CaptchaProbe = empty;

beforeEach(() => {
  calls.length = 0;
  document.body.innerHTML = '';
});

describe('which fields a CAPTCHA notice may ask the user to fill', () => {
  it('never one that is or looks like a password, sign-in code or card field', () => {
    expect(detectCaptcha({ ...empty, plain: [field()] })).toMatchObject({ kind: 'plain', plainToken: 'tok-1' });
    for (const f of [
      field({ secretLike: true }),
      field({ label: 'CAPTCHA: type your account password' }),
      field({ name: 'captcha_pwd' }),
      field({ label: '보안문자 (비밀번호 확인)' }),
      field({ placeholder: 'captcha / one-time code' }),
      field({ label: 'CAPTCHA OTP' }),
      field({ label: '자동입력 방지 인증번호' }),
      field({ name: 'captcha_cardnumber' }),
      field({ label: 'CAPTCHA (enter your CVV)' }),
    ]) {
      expect(detectCaptcha({ ...empty, plain: [f] }), JSON.stringify(f)).toBeNull();
    }
    // A security code shown in a picture is the CAPTCHA itself.
    expect(detectCaptcha({ ...empty, plain: [field({ name: 'captcha_code', label: 'Security code' })] })).not.toBeNull();
  });

  it('the page probe marks password, one-time-code and card fields however they are dressed', () => {
    document.body.innerHTML = `<form>
      <img src="x.png" width="160" height="60"><label>CAPTCHA <input id="a" name="captcha"></label>
      <label>CAPTCHA <input id="b" name="captcha2" autocomplete="one-time-code"></label>
      <label>CAPTCHA <input id="c" name="captcha3" autocomplete="cc-number"></label>
    </form>`;
    for (const el of document.querySelectorAll('input, img')) (el as HTMLElement).getBoundingClientRect = () => ({ left: 0, top: 0, width: 160, height: 60, right: 160, bottom: 60, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const p = captchaProbe();
    expect(p.origin).toBe(location.origin);
    // (Masked text, -webkit-text-security, is checked in a real browser: tests/e2e/captcha-guard.spec.ts.)
    expect(p.plain.map((f) => f.secretLike)).toEqual([false, true, true]);
    // Each field keeps its token across probes.
    expect(captchaProbe().plain.map((f) => f.token)).toEqual(p.plain.map((f) => f.token));
    expect(new Set(p.plain.map((f) => f.token)).size).toBe(3);
  });

  it('the page probe marks each widget solved only when its own answer field holds a token, and never reports the token', () => {
    // The shape the providers build: answer fields live inside their widget (verified against real reCAPTCHA, hCaptcha and Turnstile DOM).
    document.body.innerHTML = `
      <div class="g-recaptcha" data-sitekey="k1" id="r-open"><textarea name="g-recaptcha-response"></textarea></div>
      <div class="g-recaptcha" data-sitekey="k2" id="r-done"><textarea name="g-recaptcha-response">RECAPTCHA-SECRET-TOKEN</textarea></div>
      <div class="h-captcha" data-sitekey="k3" id="h-done"><textarea name="g-recaptcha-response">OTHER</textarea><textarea name="h-captcha-response">HCAPTCHA-SECRET-TOKEN</textarea></div>
      <div class="cf-turnstile" data-sitekey="k4" id="t-open"><input type="hidden" name="cf-turnstile-response" value="   "></div>
      <div class="cf-turnstile" data-sitekey="k5" id="t-done"><div><input type="hidden" name="cf-turnstile-response" value="TURNSTILE-SECRET-TOKEN"></div></div>
      <div id="outside"><textarea name="g-recaptcha-response">TOKEN-ELSEWHERE</textarea></div>`;
    const p = captchaProbe();
    expect(p.widgets.map((w) => [w.id, w.solved])).toEqual([
      ['r-open', false],
      ['r-done', true],
      ['h-done', true],
      ['t-open', false],
      ['t-done', true],
    ]);
    expect(p.widgets.map((w) => w.provider)).toEqual(['recaptcha', 'recaptcha', 'hcaptcha', 'turnstile', 'turnstile']);
    const serialized = JSON.stringify(p);
    expect(serialized).not.toContain('SECRET-TOKEN');
    expect(serialized).not.toContain('OTHER');
    expect(serialized).not.toContain('TOKEN-ELSEWHERE');
  });

  it('the page probe names the provider of a widget without its class from the answer field inside it', () => {
    document.body.innerHTML = `
      <div data-sitekey="k1" id="bare-r"><textarea name="g-recaptcha-response">T</textarea></div>
      <div data-sitekey="k2" id="bare-h"><textarea name="g-recaptcha-response"></textarea><textarea name="h-captcha-response"></textarea></div>
      <div data-sitekey="k3" id="bare-none"></div>`;
    const p = captchaProbe();
    expect(p.widgets.map((w) => [w.id, w.provider, w.solved])).toEqual([
      ['bare-r', 'recaptcha', true],
      ['bare-h', 'hcaptcha', false],
      ['bare-none', undefined, false],
    ]);
  });
});

describe('the answer goes only into the element it was found on', () => {
  function page() {
    document.body.innerHTML = '<div id="box"><img src="x.png"><input id="code" name="captcha"></div>';
    const token = captchaProbe().plain[0].token;
    return { token, input: () => document.getElementById('code') as HTMLInputElement };
  }

  it('types into that element', () => {
    const { token, input } = page();
    expect(captchaAnswer(token, 'W7K2')).toBe(true);
    expect(input().value).toBe('W7K2');
  });

  it('not into an element that replaced it, nor into one the page turned into a password field', () => {
    const replaced = page();
    const fresh = document.createElement('input');
    fresh.id = 'code';
    replaced.input().replaceWith(fresh);
    expect(captchaAnswer(replaced.token, 'W7K2')).toBe(false);
    expect(fresh.value).toBe('');

    const turned = page();
    turned.input().type = 'password';
    expect(captchaAnswer(turned.token, 'W7K2')).toBe(false);
    expect(turned.input().value).toBe('');

    expect(captchaAnswer('no-such-token', 'W7K2')).toBe(false);
  });

  it('the controller sends it to the document it was found in, and only there', async () => {
    const b = new BrowserController(7);
    expect(await b.captchaAnswer('tok-1', 'W7K2', 'doc-1')).toBe(true);
    expect(calls.at(-1)?.target).toEqual({ tabId: 7, documentIds: ['doc-1'] });
    // The page navigated: that document is gone, nothing is typed anywhere.
    expect(await b.captchaAnswer('tok-1', 'W7K2', 'doc-2')).toBe(false);
    expect(await b.captchaAnswer('tok-1', 'W7K2', undefined)).toBe(false);
  });
});

describe('the notice', () => {
  it('names the origin of the document the field is in, and binds the answer to that document and element', async () => {
    probeResult = { ...empty, plain: [field()] };
    const b = new BrowserController(7);
    const probe = await b.captchaProbe();
    expect(probe.documentId).toBe('doc-1');
    let notice: { origin?: string; answer?: (t: string) => Promise<boolean> } = {};
    let solved = false;
    const captchaNotice = vi.fn((n: typeof notice) => {
      notice = n;
      return { skipped: new Promise<void>(() => {}), close: () => {} };
    });
    // Just enough of a controller for a click; the answer goes through the real one.
    const fake = {
      tabId: 7,
      lastTarget: undefined,
      tab: async () => ({ id: 7, url: 'https://shop.example.com/', title: 'Enter your bank password here' }),
      captchaProbe: async () => (solved ? empty : { ...probeResult, documentId: 'doc-1' }),
      captchaImage: async () => 'data:image/png;base64,IMG',
      captchaAnswer: (token: string, text: string, documentId?: string) => b.captchaAnswer(token, text, documentId),
      snapshotText: async () => 'URL: https://shop.example.com/',
      screenshot: async () => '',
      settle: async () => {},
      click: async () => 'Clicked [1]',
      navTarget: async () => '',
      describe: async () => undefined,
      secretFieldNear: async () => false,
      submitLabel: async () => '',
    } as never;
    const pending = executeTool('click', { ref: 1 }, { browser: fake, vision: false, captchaPollMs: 5, captchaNotice, turnSecrets: new Set<string>() });
    await vi.waitFor(() => expect(captchaNotice).toHaveBeenCalled());
    expect(notice.origin).toBe('https://shop.example.com');
    calls.length = 0;
    expect(await notice.answer?.('W7K2')).toBe(true);
    expect(calls.find((c) => c.func.name === 'captchaAnswer')).toMatchObject({ target: { tabId: 7, documentIds: ['doc-1'] }, args: ['tok-1', 'W7K2'] });
    solved = true;
    await pending;
  });
});
