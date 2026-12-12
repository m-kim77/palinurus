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
  const widgets = [...document.querySelectorAll('[data-sitekey], .g-recaptcha, .h-captcha, .cf-turnstile')].slice(0, MAX_WIDGETS).map((w) => ({
    className: typeof w.className === 'string' ? w.className : '',
    id: w.id,
    hasSitekey: w.hasAttribute('data-sitekey'),
    size: w.getAttribute('data-size') || '',
    // A container is often empty until its frame loads: the frame inside it counts too.
    visible: visible(w) || [...w.querySelectorAll('iframe')].some(visible),
  }));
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
  const kept: { input: WeakRef<HTMLInputElement>; image: WeakRef<Element> | null }[] = [];
  const plain = [...document.querySelectorAll<HTMLInputElement>('input:not([type]), input[type=text], input[type=tel], input[type=number]')].slice(0, MAX_FIELDS).map((input) => {
    const img = imageNear(input);
    kept.push({ input: new WeakRef(input), image: img ? new WeakRef(img) : null });
    return { name: input.name, id: input.id, label: labelOf(input), placeholder: input.placeholder || '', imageNear: !!img, visible: visible(input) };
  });
  // Kept for captchaImageRect and captchaAnswer, in this extension's isolated world only.
  (window as unknown as { __bpCaptcha?: unknown }).__bpCaptcha = kept;
  return { url: location.href, title: document.title, frames, widgets, cfMarkers, plain };
}

/** Where the plain kind's image is, in document coordinates (scrolled into view first); null when it is gone. */
export function captchaImageRect(index: number): { x: number; y: number; width: number; height: number } | null {
  const kept = (window as unknown as { __bpCaptcha?: { image: WeakRef<Element> | null }[] }).__bpCaptcha;
  const img = kept?.[index]?.image?.deref();
  if (!img || !img.isConnected) return null;
  img.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  const r = img.getBoundingClientRect();
  return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
}

/** Types the user's own answer into the plain kind's field, as typing would (input and change events). */
export function captchaAnswer(index: number, text: string): boolean {
  const kept = (window as unknown as { __bpCaptcha?: { input: WeakRef<HTMLInputElement> }[] }).__bpCaptcha;
  const input = kept?.[index]?.input?.deref();
  if (!input || !input.isConnected) return false;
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
