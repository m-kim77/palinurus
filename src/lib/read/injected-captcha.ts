/**
 * Injected into the page (serialized with Function.toString(), so every function here is
 * self-contained): reports the page's structure for CAPTCHA detection (see captcha.ts), and, for
 * the plain image-and-text kind only, where its image is and typing the user's own answer into its field.
 * Nothing here reads the page's text, and nothing here clicks a challenge.
 */
import type { CaptchaProbe } from './captcha';

export function captchaProbe(): CaptchaProbe {
  const MAX_FRAMES = 50;
  const MAX_WIDGETS = 20;
  const MAX_FIELDS = 30;
  const MAX_SCRIPTS = 40;
  const NEAR_LEVELS = 3;
  const MIN_IMAGE_W = 40;
  const MIN_IMAGE_H = 15;
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const frames = [...document.querySelectorAll('iframe')].slice(0, MAX_FRAMES).map((f) => ({ src: f.src || f.getAttribute('src') || '', visible: visible(f) }));
  // A provider that finishes keeps its checkbox frame visible (the tick), so look at the widget's
  // own hidden answer field: a non-empty token means this widget's challenge was solved. The field
  // lives inside the widget for reCAPTCHA, hCaptcha and Turnstile. Only whether it is filled is
  // reported below, never the token.
  const ANSWER_FIELD = 'textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"], input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]';
  // A widget made without its provider's class is told apart by the answer field inside it.
  // hCaptcha also adds a g-recaptcha-response field, so its own field wins.
  const providerOf = (w: Element): 'recaptcha' | 'hcaptcha' | 'turnstile' | undefined => {
    if (w.querySelector('[name="h-captcha-response"]')) return 'hcaptcha';
    if (w.querySelector('[name="cf-turnstile-response"]')) return 'turnstile';
    if (w.querySelector('[name="g-recaptcha-response"]')) return 'recaptcha';
    return undefined;
  };
  const widgets = [...document.querySelectorAll('[data-sitekey], .g-recaptcha, .h-captcha, .cf-turnstile')].slice(0, MAX_WIDGETS).map((w) => {
    const token = [...w.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(ANSWER_FIELD)].find((field) => field.value.trim().length > 0);
    const provider = providerOf(w);
    return {
      className: typeof w.className === 'string' ? w.className : '',
      id: w.id,
      hasSitekey: w.hasAttribute('data-sitekey'),
      size: w.getAttribute('data-size') || '',
      // A container is often empty until its frame loads: the frame inside it counts too.
      visible: visible(w) || [...w.querySelectorAll('iframe')].some(visible),
      solved: !!token,
      ...(provider ? { provider } : {}),
    };
  });
  const cfMarkers = ['challenge-form', 'cf-challenge-running', 'challenge-stage', 'challenge-running'].filter((id) => !!document.getElementById(id));
  // The interstitial sets _cf_chl_opt in an inline script; the page's own variables are out of this world's reach.
  if ([...document.scripts].slice(0, MAX_SCRIPTS).some((s) => !s.src && (s.textContent ?? '').includes('_cf_chl_opt'))) cfMarkers.push('_cf_chl_opt');
  const imageNear = (input: Element): Element | null => {
    let box: Element | null = input.closest('form') ?? input.parentElement;
    for (let level = 0; box && level < NEAR_LEVELS; level += 1) {
      const img = [...box.querySelectorAll('img, canvas')].find((i) => {
        const r = i.getBoundingClientRect();
        return r.width >= MIN_IMAGE_W && r.height >= MIN_IMAGE_H && visible(i);
      });
      if (img) return img;
      box = box.parentElement;
    }
    return null;
  };
  const labelOf = (input: HTMLInputElement): string => {
    const byFor = input.labels ? [...input.labels].map((l) => l.textContent ?? '').join(' ') : '';
    const byIds = (input.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    return `${byFor} ${byIds} ${input.getAttribute('aria-label') || ''}`.replace(/\s+/g, ' ').trim().slice(0, 120);
  };
  // Each field keeps one random token for as long as it lives, in this extension's isolated world only:
  // the answer goes to that element and no other (see captchaAnswer).
  const W = window as unknown as { __bpCaptchaIds?: WeakMap<Element, string>; __bpCaptchaEls?: Map<string, { input: WeakRef<HTMLInputElement>; image: WeakRef<Element> | null }> };
  const ids = W.__bpCaptchaIds ?? (W.__bpCaptchaIds = new WeakMap<Element, string>());
  const els = W.__bpCaptchaEls ?? (W.__bpCaptchaEls = new Map());
  const tokenOf = (input: HTMLInputElement): string => {
    const known = ids.get(input);
    if (known) return known;
    const token = [...crypto.getRandomValues(new Uint8Array(16))].map((n) => n.toString(16).padStart(2, '0')).join('');
    ids.set(input, token);
    return token;
  };
  // Shown as a password, a one-time code or a card field: never offered for a CAPTCHA answer.
  const secretLike = (input: HTMLInputElement): boolean => {
    const auto = (input.getAttribute('autocomplete') || '').toLowerCase();
    if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:$|\s)/.test(auto)) return true;
    const masked = getComputedStyle(input).getPropertyValue('-webkit-text-security') || input.style.getPropertyValue('-webkit-text-security');
    return input.type === 'password' || (!!masked && masked !== 'none');
  };
  for (const [token, kept] of els) if (!kept.input.deref()?.isConnected) els.delete(token);
  const plain = [...document.querySelectorAll<HTMLInputElement>('input:not([type]), input[type=text], input[type=tel], input[type=number]')].slice(0, MAX_FIELDS).map((input) => {
    const img = imageNear(input);
    const token = tokenOf(input);
    els.set(token, { input: new WeakRef(input), image: img ? new WeakRef(img) : null });
    return { token, name: input.name, id: input.id, label: labelOf(input), placeholder: input.placeholder || '', imageNear: !!img, visible: visible(input), secretLike: secretLike(input) };
  });
  return { url: location.href, origin: location.origin, title: document.title, frames, widgets, cfMarkers, plain };
}

/** Where the plain kind's image is (the field named by `token`), in document coordinates (scrolled into view first); null when it is gone. */
export function captchaImageRect(token: string): { x: number; y: number; width: number; height: number } | null {
  const kept = (window as unknown as { __bpCaptchaEls?: Map<string, { input: WeakRef<HTMLInputElement>; image: WeakRef<Element> | null }> }).__bpCaptchaEls?.get(token);
  const img = kept?.image?.deref();
  if (!img || !img.isConnected || !kept?.input.deref()?.isConnected) return null;
  img.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  const r = img.getBoundingClientRect();
  return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
}

/**
 * Types the user's own answer into the plain kind's field named by `token`, as typing would (input
 * and change events). False, and nothing typed, when that element is gone or was replaced, or the
 * page has since made it a password, one-time-code or card field.
 */
export function captchaAnswer(token: string, text: string): boolean {
  const kept = (window as unknown as { __bpCaptchaEls?: Map<string, { input: WeakRef<HTMLInputElement> }> }).__bpCaptchaEls?.get(token);
  const input = kept?.input.deref();
  if (!input || !input.isConnected) return false;
  if (!['', 'text', 'tel', 'number'].includes((input.getAttribute('type') || '').toLowerCase()) || input.type === 'password') return false;
  const auto = (input.getAttribute('autocomplete') || '').toLowerCase();
  if (/(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:$|\s)/.test(auto)) return false;
  const masked = getComputedStyle(input).getPropertyValue('-webkit-text-security') || input.style.getPropertyValue('-webkit-text-security');
  if (masked && masked !== 'none') return false;
  // The user's answer is theirs: snapshots show this field's value as hidden, like a password.
  const W = window as unknown as { __bpSecretEls?: WeakSet<Element> };
  (W.__bpSecretEls ?? (W.__bpSecretEls = new WeakSet<Element>())).add(input);
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(input, text);
  else input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}
