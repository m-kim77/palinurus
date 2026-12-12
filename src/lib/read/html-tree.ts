/**
 * The HTML of chosen elements as the page sends it (see injected-html.ts): a tree of elements and
 * text, read to the depth asked for, with long values capped but their full length kept. Credentials
 * are masked here, before html-render.ts shortens anything.
 */
import { maskedText } from '../mask/shown';
import { CREDENTIAL_MASK, looksLikeCredential } from './credentials';

export interface HtmlAttr {
  name: string;
  value: string;
  /** Length of the value on the page (the page may send only its start). */
  length: number;
}

export interface HtmlText {
  kind: 'text';
  /** Whitespace collapsed; possibly only the start. */
  text: string;
  length: number;
}

export interface HtmlElement {
  kind: 'element';
  tag: string;
  attrs: HtmlAttr[];
  /** The children read (none below the depth asked for). */
  children: HtmlNode[];
  /** Element and non-blank text children on the page. */
  childCount: number;
  /** Length of its innerHTML on the page. */
  inner: number;
  /** Children the page did not read because the node limit was reached. */
  notRead?: number;
}

export type HtmlNode = HtmlText | HtmlElement;

/** One requested ref, as the page answers it. */
export type HtmlItem =
  | { ref: number; status: 'ok'; tag: string; outer: number; up: number; docUrl: string; node: HtmlElement }
  | { ref: number; status: 'missing' }
  | { ref: number; status: 'same'; as: number };

export interface HtmlMasking {
  /** The element's site is one the user opened up: credential-like values are shown. */
  reveal: boolean;
  /** Vault and typed-secret masking. */
  mask?: (s: string) => string;
}

const SECRET_INPUT_TYPES = new Set(['hidden', 'password']);

const attrValue = (e: HtmlElement, name: string) => e.attrs.find((a) => a.name === name)?.value ?? '';

/** Whether this attribute of this element may hold a credential. */
function isCredentialAttr(e: HtmlElement, attr: HtmlAttr): boolean {
  if (looksLikeCredential(attr.name)) return true;
  if (e.tag === 'input' && attr.name === 'value') {
    const type = attrValue(e, 'type').toLowerCase();
    return SECRET_INPUT_TYPES.has(type) || looksLikeCredential(attrValue(e, 'name')) || looksLikeCredential(attrValue(e, 'id'));
  }
  if (e.tag === 'meta' && attr.name === 'content') {
    return ['name', 'property', 'http-equiv', 'itemprop'].some((n) => looksLikeCredential(attrValue(e, n)));
  }
  return false;
}

/** Elements whose text is not shown as text on the page, and may carry credentials. */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'noscript']);
/** Attributes that hold addresses, inline code or data, where a credential may be written. */
const URL_ATTRS = new Set(['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'ping', 'cite', 'background', 'data', 'content']);
const scansAttr = (name: string) => URL_ATTRS.has(name) || name.startsWith('data-') || name.startsWith('on');

/** A value after vault masking; what the page left out stays counted. */
function masked<T extends { length: number }>(value: string, item: T, mask?: (s: string) => string): { value: string; length: number } {
  if (!mask) return { value, length: item.length };
  const out = mask(value);
  return { value: out, length: out.length + Math.max(0, item.length - value.length) };
}

/** The tree with credential-like values replaced (unless revealed) and vault secrets masked; `masked` says whether any credential was hidden. */
export function maskHtmlTree(node: HtmlElement, m: HtmlMasking): { node: HtmlElement; masked: boolean } {
  let hid = false;
  /** Vault masking, then (unless revealed) credential values written inside the text. */
  const scan = (value: string, item: { length: number }, credentials: boolean) => {
    const v = masked(value, item, m.mask);
    if (m.reveal || !credentials) return v;
    const out: string = maskedText(v.value);
    if (out === v.value) return v;
    hid = true;
    return { value: out, length: v.length + out.length - v.value.length };
  };
  const walk = (e: HtmlElement): HtmlElement => ({
    ...e,
    attrs: e.attrs.map((a) => {
      if (!m.reveal && a.value && isCredentialAttr(e, a)) {
        hid = true;
        return { name: a.name, value: CREDENTIAL_MASK, length: CREDENTIAL_MASK.length };
      }
      const v = scan(a.value, a, scansAttr(a.name));
      return { name: a.name, value: v.value, length: v.length };
    }),
    children: e.children.map((c) => {
      if (c.kind === 'element') return walk(c);
      const v = scan(c.text, c, RAW_TEXT_TAGS.has(e.tag));
      return { kind: 'text', text: v.value, length: v.length };
    }),
  });
  const out = walk(node);
  return { node: out, masked: hid };
}
