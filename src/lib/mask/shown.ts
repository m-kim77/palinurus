/**
 * The one path from stored data to text a model or an export sees: mask first, then search or
 * filter (`find`), then cut (`cut`). `Masked` marks text that went through `shown`, so the order
 * is checked by the compiler.
 */
import { maskCredentialText } from '../read/credentials';
import { hideValues, heldSecrets, maskBodyStructure, REDACTED } from './body';
import { maskHeaderValue } from './header';
import type { MaskPolicy } from './policy';
import { maskFreeText } from './text';
import { redactAnyUrl } from './url';

declare const MASKED: unique symbol;
export type Masked = string & { readonly [MASKED]: true };

export type ShownKind = 'url' | 'header' | 'body' | 'text' | 'storage-value';

export interface ShownExtra {
  /** The header's name, for kind "header". */
  readonly name?: string;
  /** The stored text was cut at capture: a token-shaped run touching its end is treated as secret. */
  readonly truncated?: boolean;
  /** Values known to be secret from elsewhere (other frames of a socket, the request's own headers). */
  readonly secrets?: readonly string[];
}

/** Characters of a token; a run of at least CUT_TOKEN_MIN of them touching the end of text cut at capture is hidden. */
const TOKEN_CHAR = /[\w\-+/=.~%]/;
const CUT_TOKEN_MIN = 3;

/** Scanned back from the end (a regular expression anchored at the end rescans a long run from every start). */
function hideCutToken(text: string): string {
  let start = text.length;
  while (start > 0 && TOKEN_CHAR.test(text[start - 1])) start--;
  return text.length - start >= CUT_TOKEN_MIN ? `${text.slice(0, start)}${REDACTED}` : text;
}

function structural(kind: ShownKind, text: string, extra: ShownExtra): string {
  switch (kind) {
    case 'url':
      return redactAnyUrl(text);
    case 'header':
      return maskHeaderValue(extra.name ?? '', text);
    case 'body':
    case 'storage-value':
      return maskBodyStructure(text);
    case 'text':
      return text;
  }
}

function masked(kind: ShownKind, text: string, extra: ShownExtra): string {
  const held = kind === 'body' || kind === 'storage-value' ? heldSecrets(text) : [];
  const out = maskCredentialText(maskFreeText(structural(kind, text, extra)));
  const hidden = hideValues(out, [...held, ...(extra.secrets ?? [])]);
  return extra.truncated ? hideCutToken(hidden) : hidden;
}

/** The text as it may be shown: every masking helper that can apply, applied; typed and vault secrets always. */
export function shown(kind: ShownKind, text: string, policy: MaskPolicy, extra: ShownExtra = {}): Masked {
  const base = policy.raw ? text : masked(kind, text, extra);
  return policy.mask(base) as Masked;
}

/** Concatenation of masked pieces stays masked. */
export function joinMasked(parts: readonly (Masked | '')[], sep = ''): Masked {
  return parts.join(sep) as Masked;
}

/** Fixed text written by Palinurus itself (labels, notes): nothing to mask in it. */
export function plain(text: string): Masked {
  return text as Masked;
}

/** Whether masked text contains the query, case ignored: a hidden value can never be confirmed by its hits. */
export function find(text: Masked, query: string): boolean {
  const q = query.trim().toLowerCase();
  return !q || text.toLowerCase().includes(q);
}

export type CutNote = (length: number, max: number) => string;
const defaultNote: CutNote = (n) => `… (${n} chars)`;

/** Masked text cut last, to at most `max` characters plus the note. */
export function cut(text: Masked, max: number, note: CutNote = defaultNote): Masked {
  return (text.length > max ? `${text.slice(0, Math.max(0, max))}${note(text.length, max)}` : text) as Masked;
}

const NO_RAW: MaskPolicy = { raw: false, mask: (s) => s };

/** An address as anything outside the per-site policy may show it (run records, reports, image lists): always masked. */
export function maskedUrl(url: string): Masked {
  return shown('url', url, NO_RAW);
}

/** Free text as anything outside the per-site policy may show it: credentials hidden, always. */
export function maskedText(text: string, kind: 'text' | 'storage-value' = 'text'): Masked {
  return shown(kind, text, NO_RAW);
}
