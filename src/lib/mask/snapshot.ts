/** A page snapshot as a model may see it: every address masked under its own site's policy. */
import type { PageSnapshot, SnapshotElement, SnapshotForm } from '../browser/injected-snapshot';
import { maskSnapshotCredentials } from '../read/credentials';
import { policyFor, type MaskContext } from './policy';
import { shown } from './shown';

function absolute(address: string, base: string): string | undefined {
  try {
    return new URL(address, base).href;
  } catch {
    return undefined;
  }
}

/** An address on the page, masked under the policy of the address itself (a link may lead to another site). */
function addressOf(address: string, base: string, ctx: MaskContext): string {
  return shown('url', address, policyFor(absolute(address, base), ctx));
}

function element(e: SnapshotElement, base: string, ctx: MaskContext): SnapshotElement {
  return e.href ? { ...e, href: addressOf(e.href, base, ctx) } : e;
}

function form(f: SnapshotForm, base: string, ctx: MaskContext): SnapshotForm {
  return f.action ? { ...f, action: addressOf(f.action, base, ctx) } : f;
}

export function shownSnapshot(s: PageSnapshot, ctx: MaskContext): PageSnapshot {
  const policy = policyFor(s.url, ctx);
  const base = maskSnapshotCredentials(s, { reveal: policy.raw, mask: ctx.mask });
  return {
    ...base,
    url: shown('url', s.url, policy),
    title: shown('text', s.title, policy),
    elements: base.elements.map((e) => element(e, s.url, ctx)),
    ...(base.forms ? { forms: base.forms.map((f) => form(f, s.url, ctx)) } : {}),
  };
}
