/** A recorded request as the model or an export may see it: every text field through `shown`. */
import type { NetEntry } from '../browser/network';
import { headerEchoes } from './echo';
import { policyFor, type MaskContext, type MaskPolicy } from './policy';
import { shown, type Masked } from './shown';

declare const SHOWN_ENTRY: unique symbol;
/** A NetEntry whose text fields have all been masked under one policy. */
/** A recorded request with every text field masked; its texts are typed as masked so they can be searched and cut. */
export type ShownEntry = NetEntry & {
  readonly [SHOWN_ENTRY]: true;
  readonly url: Masked;
  readonly postData?: Masked;
  readonly responseBody?: Masked;
};

/**
 * Raw-ness of a recorded request: its own address, and for a resend the address it was resent from
 * (those headers went out again); never raw when sent as a saved identity.
 */
export function entryPolicy(e: Pick<NetEntry, 'url' | 'asIdentity' | 'identityRef' | 'resentFromUrl'>, ctx: MaskContext): MaskPolicy {
  return policyFor(e.url, ctx, { asIdentity: !!(e.asIdentity || e.identityRef), alsoFrom: e.resentFromUrl ? [e.resentFromUrl] : [] });
}

function headers(h: Record<string, string> | undefined, policy: MaskPolicy, secrets: readonly string[]): Record<string, string> | undefined {
  if (!h) return h;
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, shown('header', String(v), policy, { name: k, secrets })]));
}

const opt = (v: string | undefined, f: (s: string) => Masked): string | undefined => (v == null ? v : f(v));

export function shownEntry(e: NetEntry, policy: MaskPolicy): ShownEntry {
  const secrets = policy.raw ? [] : headerEchoes(e.requestHeaders);
  const text = (s: string) => shown('text', s, policy, { secrets });
  const url = (s: string) => shown('url', s, policy, { secrets });
  const body = (s: string, truncated?: boolean) => shown('body', s, policy, { secrets, truncated });
  const masked: NetEntry = {
    ...e,
    url: url(e.url),
    redirectedTo: opt(e.redirectedTo, url),
    requestHeaders: headers(e.requestHeaders, policy, secrets) ?? {},
    responseHeaders: headers(e.responseHeaders, policy, secrets),
    postData: opt(e.postData, (s) => body(s)),
    responseBody: e.responseBody == null || e.responseBodyBase64 ? e.responseBody : body(e.responseBody, e.bodyTruncated),
    statusText: opt(e.statusText, text),
    errorText: opt(e.errorText, text),
    bodyNote: opt(e.bodyNote, text),
    actionLabel: opt(e.actionLabel, text),
    initiator: e.initiator?.map(text),
    resendNote: opt(e.resendNote, text),
    resentFromUrl: opt(e.resentFromUrl, url),
  };
  return masked as ShownEntry;
}

/** Text built only from a shown entry's fields (and fixed words) is masked text. */
export function entryText(e: ShownEntry, build: (e: ShownEntry) => string): Masked {
  return build(e) as Masked;
}
