import { describe, expect, it, vi } from 'vitest';
import { captchaText, detectCaptcha, waitForCaptchaGone, type CaptchaProbe } from '../../src/lib/read/captcha';

const probe = (p: Partial<CaptchaProbe> = {}): CaptchaProbe => ({ url: 'https://shop.example/login', origin: 'https://shop.example', title: 'Log in', frames: [], widgets: [], cfMarkers: [], plain: [], ...p });

describe('detectCaptcha: positive cases', () => {
  it.each([
    ['https://www.google.com/recaptcha/api2/anchor?k=abc&size=normal', 'recaptcha'],
    ['https://www.recaptcha.net/recaptcha/api2/bframe?k=abc', 'recaptcha'],
    ['https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox', 'hcaptcha'],
    ['https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc/light/normal', 'turnstile'],
  ])('finds a visible challenge frame from %s', (src, kind) => {
    expect(detectCaptcha(probe({ frames: [{ src, visible: true }] }))?.kind).toBe(kind);
  });

  it.each([
    ['g-recaptcha', 'recaptcha'],
    ['h-captcha', 'hcaptcha'],
    ['cf-turnstile', 'turnstile'],
    ['my-widget', 'sitekey'],
  ])('finds a visible container with data-sitekey (class %s)', (className, kind) => {
    expect(detectCaptcha(probe({ widgets: [{ className, id: '', hasSitekey: true, size: '', visible: true }] }))?.kind).toBe(kind);
  });

  it('finds a Cloudflare interstitial by its markers', () => {
    expect(detectCaptcha(probe({ title: 'Just a moment...', cfMarkers: ['challenge-form'] }))?.kind).toBe('cloudflare');
    expect(detectCaptcha(probe({ cfMarkers: ['_cf_chl_opt'] }))?.kind).toBe('cloudflare');
  });

  it.each([
    [{ name: 'captcha', id: '', label: '', placeholder: '' }],
    [{ name: '', id: 'captchaInput', label: '', placeholder: '' }],
    [{ name: 'code', id: '', label: '보안문자 입력', placeholder: '' }],
    [{ name: 'answer', id: '', label: '', placeholder: '자동입력 방지문자' }],
  ])('finds the plain kind: an image next to a text field that says captcha (%j)', (field) => {
    const r = detectCaptcha(probe({ plain: [{ ...field, token: 't0', imageNear: true, visible: true, secretLike: false }] }));
    expect(r?.kind).toBe('plain');
    expect(r?.plainToken).toBe('t0');
  });

  it('names the kind for people', () => {
    expect(detectCaptcha(probe({ cfMarkers: ['challenge-form'] }))?.label).toMatch(/Cloudflare/);
    expect(detectCaptcha(probe({ widgets: [{ className: 'g-recaptcha', id: '', hasSitekey: true, size: '', visible: true }] }))?.label).toMatch(/reCAPTCHA/);
  });
});

describe('detectCaptcha: negative cases', () => {
  it('ignores a page that merely mentions the word', () => {
    expect(detectCaptcha(probe({ title: 'How CAPTCHA works — a guide to reCAPTCHA and hCaptcha' }))).toBeNull();
  });

  it('ignores hidden frames and containers', () => {
    expect(detectCaptcha(probe({ frames: [{ src: 'https://www.google.com/recaptcha/api2/anchor?k=a', visible: false }], widgets: [{ className: 'g-recaptcha', id: '', hasSitekey: true, size: '', visible: false }] }))).toBeNull();
  });

  it('ignores invisible reCAPTCHA (the badge, size=invisible) until a challenge shows', () => {
    expect(detectCaptcha(probe({ frames: [{ src: 'https://www.google.com/recaptcha/api2/anchor?k=a&size=invisible', visible: true }] }))).toBeNull();
    expect(detectCaptcha(probe({ widgets: [{ className: 'g-recaptcha', id: 'submit', hasSitekey: true, size: 'invisible', visible: true }] }))).toBeNull();
  });

  it('ignores frames of other sites and a container without a site key', () => {
    expect(detectCaptcha(probe({ frames: [{ src: 'https://www.youtube.com/embed/x', visible: true }] }))).toBeNull();
    expect(detectCaptcha(probe({ widgets: [{ className: 'my-widget', id: '', hasSitekey: false, size: '', visible: true }] }))).toBeNull();
  });

  it('ignores a code field with an image that does not say captcha (a 2FA code next to a logo)', () => {
    expect(detectCaptcha(probe({ plain: [{ token: 't0', name: 'otp', id: 'code', label: 'Verification code', placeholder: '', imageNear: true, visible: true, secretLike: false }] }))).toBeNull();
  });

  it('ignores a captcha-named field without an image next to it, or a hidden one', () => {
    expect(detectCaptcha(probe({ plain: [{ token: 't0', name: 'captcha', id: '', label: '', placeholder: '', imageNear: false, visible: true, secretLike: false }] }))).toBeNull();
    expect(detectCaptcha(probe({ plain: [{ token: 't0', name: 'captcha', id: '', label: '', placeholder: '', imageNear: true, visible: false, secretLike: false }] }))).toBeNull();
  });

  it('needs a Cloudflare marker, not just the title', () => {
    expect(detectCaptcha(probe({ title: 'Just a moment...' }))).toBeNull();
  });
});

describe('detectCaptcha: a widget is done once it carries an answer token', () => {
  const widget = (className: string, solved?: boolean) => ({ className, id: '', hasSitekey: true, size: '', visible: true, ...(solved === undefined ? {} : { solved }) });
  const anchor = { src: 'https://www.google.com/recaptcha/api2/anchor?k=abc&size=normal', visible: true };
  const hcaptchaFrame = { src: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox', visible: true };
  const turnstileFrame = { src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc/light/normal', visible: true };

  it('a solved reCAPTCHA no longer counts, though its checkbox frame stays on screen', () => {
    // Real reCAPTCHA v2: after success the anchor frame remains visible with a tick; g-recaptcha-response is filled.
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [widget('g-recaptcha', true)] }))).toBeNull();
  });

  it('hCaptcha and Turnstile likewise, frames and all', () => {
    expect(detectCaptcha(probe({ frames: [hcaptchaFrame], widgets: [widget('h-captcha', true)] }))).toBeNull();
    expect(detectCaptcha(probe({ frames: [turnstileFrame], widgets: [widget('cf-turnstile', true)] }))).toBeNull();
  });

  it('an open widget still counts: an empty or missing token, or a frame without a widget', () => {
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [widget('g-recaptcha', false)] }))?.kind).toBe('recaptcha');
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [widget('g-recaptcha')] }))?.kind).toBe('recaptcha');
    expect(detectCaptcha(probe({ frames: [hcaptchaFrame], widgets: [widget('h-captcha', false)] }))?.kind).toBe('hcaptcha');
    expect(detectCaptcha(probe({ frames: [turnstileFrame] }))?.kind).toBe('turnstile');
  });

  it('with two widgets, one solved and one open, the page is still challenged; both solved clears it', () => {
    const one = widget('g-recaptcha', true);
    const two = widget('g-recaptcha', false);
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [one, two] }))?.kind).toBe('recaptcha');
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [one, { ...two, solved: true }] }))).toBeNull();
  });

  it('a widget without the provider class is matched to its frame by its answer field', () => {
    // <div data-sitekey> rendered explicitly: no g-recaptcha class, but the probe saw g-recaptcha-response inside it.
    const bare = (provider: 'recaptcha' | 'hcaptcha' | 'turnstile', solved: boolean) => ({ ...widget('', solved), provider });
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [bare('recaptcha', true)] }))).toBeNull();
    expect(detectCaptcha(probe({ frames: [hcaptchaFrame], widgets: [bare('hcaptcha', true)] }))).toBeNull();
    expect(detectCaptcha(probe({ frames: [turnstileFrame], widgets: [bare('turnstile', true)] }))).toBeNull();
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [bare('recaptcha', false)] }))?.kind).toBe('recaptcha');
    // An open bare widget is named after its provider, not just "sitekey".
    expect(detectCaptcha(probe({ widgets: [bare('hcaptcha', false)] }))?.kind).toBe('hcaptcha');
    // A solved widget of another provider does not clear this frame.
    expect(detectCaptcha(probe({ frames: [anchor], widgets: [bare('hcaptcha', true)] }))?.kind).toBe('recaptcha');
  });
});

describe('waitForCaptchaGone', () => {
  const finding = { kind: 'recaptcha' as const, label: 'reCAPTCHA' };
  const deps = (results: (typeof finding | null)[]) => {
    let i = 0;
    let t = 0;
    return {
      probe: vi.fn(async () => results[Math.min(i++, results.length - 1)]),
      sleep: async (ms: number) => {
        t += ms;
      },
      now: () => t,
    };
  };

  it('returns gone as soon as the challenge is no longer found', async () => {
    const d = deps([finding, finding, null]);
    expect(await waitForCaptchaGone(d, { pollMs: 1000, skipped: new Promise(() => {}) })).toBe('gone');
    expect(d.probe).toHaveBeenCalledTimes(3);
  });

  it('returns timeout after the bound', async () => {
    const d = deps([finding]);
    expect(await waitForCaptchaGone(d, { pollMs: 1000, timeoutMs: 5000, skipped: new Promise(() => {}) })).toBe('timeout');
  });

  it('returns skipped when the user presses Skip', async () => {
    const d = deps([finding]);
    let skip = () => {};
    const skipped = new Promise<void>((r) => (skip = r));
    const run = waitForCaptchaGone({ ...d, sleep: () => new Promise((r) => setTimeout(r, 5)) }, { pollMs: 1000, skipped });
    skip();
    expect(await run).toBe('skipped');
  });

  it('returns aborted when the run is stopped', async () => {
    const d = deps([finding]);
    const ctrl = new AbortController();
    ctrl.abort();
    expect(await waitForCaptchaGone(d, { pollMs: 1000, skipped: new Promise(() => {}), signal: ctrl.signal })).toBe('aborted');
  });

  it('keeps waiting through a probe that fails (the page is loading)', async () => {
    let n = 0;
    const d = { ...deps([]), probe: async () => (n++ < 2 ? Promise.reject(new Error('loading')) : null) };
    expect(await waitForCaptchaGone(d, { pollMs: 1000, timeoutMs: 60_000, skipped: new Promise(() => {}) })).toBe('gone');
  });
});

describe('captchaText', () => {
  const f = { kind: 'turnstile' as const, label: 'Cloudflare Turnstile' };
  it('tells the model only the user can solve it and it must not try, when nobody can be asked', () => {
    const text = captchaText(f, 'unattended');
    expect(text).toMatch(/CAPTCHA \(Cloudflare Turnstile\) is shown/);
    expect(text).toMatch(/Only the user can solve it/);
    expect(text).toMatch(/do not try/i);
  });
  it('says it is gone after the user solved it', () => {
    expect(captchaText(f, 'gone')).toMatch(/solved .* gone/);
  });
  it('says it is still shown and the user must be told, after Skip or the time limit', () => {
    expect(captchaText(f, 'skipped')).toMatch(/still shown[\s\S]*tell the user/i);
    expect(captchaText(f, 'timeout', 90_000)).toMatch(/still shown after 90 seconds[\s\S]*tell the user/i);
  });
});
