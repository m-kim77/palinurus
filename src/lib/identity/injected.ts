/**
 * The two functions that run inside the page for identity autofill. Like the rest of the injected
 * code they are serialized by chrome.scripting, so each is self-contained: no imports are used at
 * run time, and helpers are declared inside.
 *
 * Both run in every frame of the tab; a frame acts only when its own origin is one of the
 * adapter's and the form is on screen, so a look-alike page or a frame of another site does nothing.
 */
import type { IdentityAdapter } from './adapters';
import type { DerivedKey } from './profile';

export interface IdentityProbe {
  /** The frame that shows the form. Set by the extension, not by the page. */
  frameId?: number;
  /** Set when the form sits in a frame: the origin of the page around it. */
  embeddedIn?: string;
  matched: boolean;
  origin: string;
  /** Certificates the form offers, as shown. */
  providers: { label: string; selected: boolean }[];
  /** Consent boxes the adapter knows, as shown on the page. */
  consents: { label: string; required: boolean; checked: boolean }[];
  /** Consent boxes on the page the adapter does not know: with any of these nothing is ticked. */
  unknownConsents: number;
  hasSubmit: boolean;
  blockers: string[];
}

export interface IdentityFillPlan {
  /** Acceptable certificate texts, most preferred first; empty keeps whatever the user selected. */
  providers: string[][];
  values: Record<DerivedKey, string>;
  /** Labels of the required consents the user approved ticking; undefined = tick nothing. */
  consents?: string[];
  /** Press the request button after everything else succeeded. */
  submit: boolean;
}

export interface IdentityFillResult {
  ok: boolean;
  /** 'no_match' when this frame is not the form; otherwise a message that names fields, never values. */
  error?: string;
  origin?: string;
  filled?: number;
  provider?: string;
  consented?: string[];
  submitted?: boolean;
  /** Why the request button was not pressed although asked. */
  notSubmitted?: string;
}

export function identityProbe(adapter: IdentityAdapter): IdentityProbe {
  const none: IdentityProbe = { matched: false, origin: '', providers: [], consents: [], unknownConsents: 0, hasSubmit: false, blockers: [] };
  let origin = '';
  try {
    origin = /^https?:\/\//i.test(location.origin) ? location.origin.toLowerCase() : '';
  } catch {
    origin = '';
  }
  // Repeated from adapterAllows: this runs inside the page and can use nothing from outside itself.
  const allowedHere = adapter.origins.includes(origin) || (origin.startsWith('https://') && (adapter.originSuffixes ?? []).some((suffix) => location.hostname.toLowerCase().endsWith(suffix)));
  if (!origin || !allowedHere) return none;
  const shown = (el: Element | null): el is HTMLElement => {
    for (let n: Element | null = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || (n as HTMLElement).hidden) return false;
    }
    return !!el;
  };
  const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!shown(document.querySelector(adapter.detect))) return { ...none, origin };

  const providers = adapter.provider
    ? Array.from(document.querySelectorAll(adapter.provider.item))
        .filter(shown)
        .map((li) => ({ label: text(li.querySelector(adapter.provider!.label) ?? li), selected: li.classList.contains(adapter.provider!.selectedClass) }))
    : [];
  // Compared, not put into a selector: an id is the page's text and may hold quotes.
  const labelFor = (id: string) => Array.from(document.querySelectorAll('label')).find((l) => l.htmlFor === id) ?? null;
  const labelOf = (box: Element, fallback: string) => (box.id ? text(labelFor(box.id)) : '') || fallback;
  const known = new Set<Element>();
  const consents: IdentityProbe['consents'] = [];
  for (const c of adapter.consents) {
    const box = document.querySelector(c.selector) as HTMLInputElement | null;
    if (!box || !shown(box)) continue;
    known.add(box);
    consents.push({ label: labelOf(box, c.label), required: c.required, checked: !!box.checked });
  }
  const all = adapter.consentAll ? document.querySelector(adapter.consentAll) : null;
  const scope = adapter.consentScope ? document.querySelector(adapter.consentScope) : null;
  // The consent block not found (a redesign): every checkbox on the page counts, so a new consent is never overlooked.
  const unknownConsents = Array.from((scope ?? document).querySelectorAll('input[type=checkbox]')).filter((b) => b !== all && !known.has(b) && shown(b)).length;
  const submit = adapter.submit
    ? Array.from(document.querySelectorAll(adapter.submit.selector)).find((b) => shown(b) && text(b).replace(/\s/g, '') === adapter.submit!.text.replace(/\s/g, ''))
    : undefined;
  const blockers = (adapter.blockers ?? []).filter((b) => shown(document.querySelector(b.selector))).map((b) => b.label);
  return { matched: true, origin, providers, consents, unknownConsents, hasSubmit: !!submit, blockers };
}

export async function identityFill(adapter: IdentityAdapter, plan: IdentityFillPlan): Promise<IdentityFillResult> {
  let origin = '';
  try {
    origin = /^https?:\/\//i.test(location.origin) ? location.origin.toLowerCase() : '';
  } catch {
    origin = '';
  }
  // Repeated from adapterAllows: this runs inside the page and can use nothing from outside itself.
  const allowedHere = adapter.origins.includes(origin) || (origin.startsWith('https://') && (adapter.originSuffixes ?? []).some((suffix) => location.hostname.toLowerCase().endsWith(suffix)));
  if (!origin || !allowedHere) return { ok: false, error: 'no_match' };
  const shown = (el: Element | null): el is HTMLElement => {
    for (let n: Element | null = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || (n as HTMLElement).hidden) return false;
    }
    return !!el;
  };
  /** Behind a modal the page marks its content inert: nothing there can be used. */
  const inert = (el: Element) => !!el.closest('[inert]');
  const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const squash = (s: string) => s.replace(/\s/g, '');
  const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  if (!shown(document.querySelector(adapter.detect))) return { ok: false, error: 'no_match' };

  // 1. The certificate: the form shows its fields (and which ones) only after one is chosen.
  let provider: string | undefined;
  if (adapter.provider) {
    const spec = adapter.provider;
    const items = Array.from(document.querySelectorAll(spec.item)).filter(shown);
    const labelOf = (li: Element) => text(li.querySelector(spec.label) ?? li);
    const isSelected = (li: Element) => li.classList.contains(spec.selectedClass);
    const current = items.find(isSelected);
    if (!plan.providers.length) {
      if (!current) return { ok: false, origin, error: 'No certificate is selected on the form and the profile names none. Add one to the profile, or pick one on the page.' };
      provider = labelOf(current);
    } else {
      const wanted = plan.providers
        .map((names) => items.find((li) => names.some((n) => squash(labelOf(li)) === squash(n))))
        .find((li): li is HTMLElement => !!li);
      if (!wanted) return { ok: false, origin, error: `None of the profile's certificates is offered here (offered: ${items.map(labelOf).join(', ') || 'none'}).` };
      if (!isSelected(wanted)) {
        if (inert(wanted)) return { ok: false, origin, error: 'The form is behind a dialog; close it first.' };
        (wanted as HTMLElement).click();
        for (let i = 0; i < 30 && !isSelected(wanted); i++) await pause(50);
        if (!isSelected(wanted)) return { ok: false, origin, error: `Could not select the certificate "${labelOf(wanted)}".` };
        // Let the form re-render for this certificate before its fields are looked up.
        await pause(100);
      }
      provider = labelOf(wanted);
    }
  }

  // 2. Every field is checked before any is written: either all are filled or none.
  const covered = (el: HTMLElement): string | undefined => {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return 'nothing (it has no size)';
    const top = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + Math.min(r.height / 2, 20)));
    return top && top !== el && !el.contains(top) && !top.contains(el) ? top.tagName.toLowerCase() : undefined;
  };
  const formError = (el: HTMLElement): string | undefined => {
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    const action = (form?.getAttribute('action') ?? '').trim();
    if (!action || /^javascript:/i.test(action)) return undefined;
    try {
      const to = new URL(action, document.baseURI);
      return to.origin.toLowerCase() === origin ? undefined : 'The form submits to another site.';
    } catch {
      return 'The form has an invalid action.';
    }
  };
  const targets: { el: HTMLInputElement | HTMLSelectElement; value: string; option?: HTMLOptionElement }[] = [];
  for (const f of adapter.fields) {
    const el = document.querySelector(f.selector) as HTMLInputElement | HTMLSelectElement | null;
    if (!el || !shown(el)) {
      if (f.optional) continue;
      return { ok: false, origin, error: `The form has no visible "${f.value}" field; the page may have changed.` };
    }
    const tag = el.tagName.toLowerCase();
    if ((f.kind === 'select') !== (tag === 'select') || (f.kind === 'text' && tag !== 'input')) return { ok: false, origin, error: `The "${f.value}" field is not the expected kind of control.` };
    if (f.kind === 'text' && !['text', 'tel', 'search', 'number', ''].includes(((el as HTMLInputElement).getAttribute('type') ?? '').toLowerCase())) {
      return { ok: false, origin, error: `The "${f.value}" field is not a plain text field.` };
    }
    if (el.disabled || (el as HTMLInputElement).readOnly || inert(el)) return { ok: false, origin, error: `The "${f.value}" field cannot be edited right now (a dialog may be open).` };
    const value = plan.values[f.value] ?? '';
    if (!value) return { ok: false, origin, error: `The profile has no "${f.value}", which this form asks for. Add it in Settings → Vault.` };
    const over = covered(el);
    if (over) return { ok: false, origin, error: `Refused: the "${f.value}" field is covered by another element (${over}).` };
    const bad = formError(el);
    if (bad) return { ok: false, origin, error: `Refused: ${bad}` };
    if (f.kind === 'select') {
      const want = squash(f.options?.[value] ?? value);
      const option = Array.from((el as HTMLSelectElement).options).find((o) => squash(o.text) === want || o.value === value);
      if (!option) return { ok: false, origin, error: `The "${f.value}" list has no matching choice.` };
      targets.push({ el, value, option });
    } else {
      targets.push({ el, value });
    }
  }

  // 3. Write. Filled text fields are remembered so snapshots and screenshots show •••• instead.
  const W = window as any;
  const secretSets: WeakSet<Element>[] = [W.__bpSecretEls ?? (W.__bpSecretEls = new WeakSet<Element>())];
  try {
    const T = window.top as any;
    if (T && T !== window) secretSets.push(T.__bpSecretEls ?? (T.__bpSecretEls = new WeakSet<Element>()));
  } catch {
    /* the top frame belongs to another site: its snapshot cannot see into this frame anyway */
  }
  for (const t of targets) {
    if (t.option) {
      (t.el as HTMLSelectElement).selectedIndex = t.option.index;
    } else {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(t.el, t.value);
      else t.el.value = t.value;
      for (const set of secretSets) set.add(t.el);
    }
    t.el.dispatchEvent(new Event('input', { bubbles: true }));
    t.el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const result: IdentityFillResult = { ok: true, origin, filled: targets.length, provider, consented: [], submitted: false };

  // 4. Consents: only the required ones the user approved, and only if the page still shows exactly those.
  let consentsDone = false;
  if (plan.consents) {
    const boxes = adapter.consents
      .map((c) => ({ spec: c, box: document.querySelector(c.selector) as HTMLInputElement | null }))
      .filter((c): c is { spec: (typeof adapter.consents)[number]; box: HTMLInputElement } => !!c.box && shown(c.box));
    const labelFor = (id: string) => Array.from(document.querySelectorAll('label')).find((l) => l.htmlFor === id) ?? null;
    const labelOf = (c: { spec: { label: string }; box: Element }) => (c.box.id ? text(labelFor(c.box.id)) : '') || c.spec.label;
    const all = adapter.consentAll ? document.querySelector(adapter.consentAll) : null;
    const scope = adapter.consentScope ? document.querySelector(adapter.consentScope) : null;
    const unknown = Array.from((scope ?? document).querySelectorAll('input[type=checkbox]')).filter((b) => b !== all && !boxes.some((c) => c.box === b) && shown(b)).length;
    const required = boxes.filter((c) => c.spec.required);
    const now = required.map(labelOf).sort().join('\n');
    const approved = [...plan.consents].sort().join('\n');
    if (unknown > 0 || now !== approved) {
      result.notSubmitted = 'The consent items on the page are not the ones that were approved; they were left for you.';
    } else {
      for (const c of required) {
        if (!c.box.checked && !c.box.disabled && !inert(c.box)) c.box.click();
        if (c.box.checked) result.consented!.push(labelOf(c));
      }
      consentsDone = required.every((c) => c.box.checked);
      if (!consentsDone) result.notSubmitted = 'A required consent could not be ticked.';
    }
  }

  // 5. The request button: last, and only when nothing is left for the user to do first.
  if (plan.submit && adapter.submit && !result.notSubmitted) {
    const blockers = (adapter.blockers ?? []).filter((b) => shown(document.querySelector(b.selector))).map((b) => b.label);
    const want = squash(adapter.submit.text);
    const button = Array.from(document.querySelectorAll(adapter.submit.selector)).find((b) => shown(b) && squash(text(b)) === want) as HTMLButtonElement | undefined;
    if (blockers.length) result.notSubmitted = `You need to complete this first: ${blockers.join(', ')}.`;
    else if (!consentsDone) result.notSubmitted = 'The required consents are not ticked.';
    else if (!button || button.disabled || inert(button)) result.notSubmitted = 'The request button is not available.';
    else {
      button.click();
      result.submitted = true;
    }
  }
  return result;
}
