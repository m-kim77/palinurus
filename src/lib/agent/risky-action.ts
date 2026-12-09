/** Which tool calls are a press the user should say yes to first, and what the question (and auto-allow) is told about them. */
import type { BrowserController } from '../browser/actions';
import { isEnterCombo, isSpaceCombo } from '../browser/keys';
import { parseBool, parseRef } from './history';
import { isRiskyLabel, isRiskyUrl, uploadWhat } from './risky';
import type { ConfirmKind } from './tools';

export interface RiskyAction {
  what: string;
  kind: ConfirmKind;
  sensitive: boolean;
  /** The rest of the text the risk was read from (see ConfirmDetail.context). */
  context?: string;
}

/**
 * The control a pay/buy/delete/send action would trigger, when the user should say yes first:
 * a click on such a button, a drag that starts or ends on one, Space on a focused one, or
 * submitting a form whose button or action is one (Enter, type with submit). Also every upload.
 * `sensitive`: no standing rule may answer for the user (see ConfirmDetail).
 */
export async function riskyAction(name: string, args: Record<string, unknown>, b: BrowserController, unattended = false): Promise<RiskyAction | undefined> {
  if (name === 'click') {
    const ref = parseRef(args.ref);
    const el = await b.describe(ref);
    if (el && isRiskyLabel(el.name, el.hint)) return { what: el.name || el.hint || `[${args.ref}]`, kind: 'click', sensitive: await b.secretFieldNear(ref), context: el.hint };
    // A link named "Continue" can still lead to /account/delete.
    const to = unattended ? await b.navTarget(ref) : '';
    return to && isRiskyUrl(to) ? { what: `${el?.name || `[${args.ref}]`} → ${addressLabel(to)}`, kind: 'click', sensitive: true } : undefined;
  }
  if (name === 'navigate') {
    const url = String(args.url ?? '').trim();
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
    return unattended && isRiskyUrl(target) ? { what: addressLabel(target), kind: 'click', sensitive: true } : undefined;
  }
  if (name === 'drag') {
    // Both ends: pressing on a "Delete" button and letting go elsewhere can still trigger it.
    for (const ref of [args.from_ref, args.to_ref]) {
      if (ref == null) continue;
      const el = await b.describe(parseRef(ref));
      if (el && isRiskyLabel(el.name, el.hint)) return { what: el.name || el.hint || `[${ref}]`, kind: 'click', sensitive: true };
    }
    return undefined;
  }
  // press_key without a key presses Enter (see executeToolInner).
  const key = name === 'press_key' ? String(args.key ?? 'Enter') : '';
  if (key && isSpaceCombo(key)) {
    // Space activates a focused button but only types in a field: it never submits a form.
    const label = await b.submitLabel(0, true);
    return label && isRiskyLabel(label) ? { what: `${label} (Space)`, kind: 'click', sensitive: await b.secretFieldNear(0) } : undefined;
  }
  const enter = !!key && isEnterCombo(key);
  if (enter || ((name === 'type' || name === 'fill_saved') && parseBool(args.submit, false))) {
    const ref = enter ? 0 : parseRef(args.ref);
    const label = await b.submitLabel(ref);
    if (!label || !isRiskyLabel(label)) return undefined;
    // A saved login is a password on its way to the page.
    return { what: `${label.split(' · ')[0]} (Enter)`, kind: 'click', sensitive: name === 'fill_saved' || (await b.secretFieldNear(ref)), context: label };
  }
  // A page's text can talk the model into handing it a local file: every upload is asked about.
  if (name === 'upload_file') return { what: uploadWhat(String(args.path ?? ''), (await b.tab().catch(() => undefined))?.url), kind: 'upload', sensitive: true };
  return undefined;
}

const ADDRESS_LABEL_CHARS = 80;

/** An address as shown in a confirm question: host and path, never the query values. */
function addressLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}${u.search ? '?…' : ''}`.slice(0, ADDRESS_LABEL_CHARS);
  } catch {
    return url.slice(0, ADDRESS_LABEL_CHARS);
  }
}
