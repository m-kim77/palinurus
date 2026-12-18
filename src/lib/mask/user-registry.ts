/**
 * What the user asked to hide from the AI, as the panel holds it while it lives: every variant of
 * every value with its replacement. No imports on purpose: the vault, the text masker and the
 * model clients all read it, so it must not depend on any of them.
 */

export interface UserMaskTable {
  /** Every variant of every hidden value, with what stands in for it. */
  replacements: ReadonlyMap<string, string>;
  /** The bracketed placeholders ("[비밀번호]") the table can put into text. */
  placeholders: readonly string[];
}

const EMPTY: UserMaskTable = { replacements: new Map(), placeholders: [] };
let table: UserMaskTable = EMPTY;
let keys: readonly string[] = [];
let lowered = new Map<string, string>();
let plainRe: RegExp | undefined;
let emailRe: RegExp | undefined;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isEmailShaped = (v: string) => v.includes('@') || v.includes('%40');

function alternation(values: readonly string[], flags: string): RegExp | undefined {
  return values.length ? new RegExp(values.map(escapeRe).join('|'), flags) : undefined;
}

/** Replaces the whole table. Keys are kept longest first so the longest variant wins. */
export function setUserMaskTable(next: UserMaskTable): void {
  table = next;
  keys = [...next.replacements.keys()].sort((a, b) => b.length - a.length);
  lowered = new Map(keys.map((k) => [k.toLowerCase(), next.replacements.get(k)!] as const));
  plainRe = alternation(keys.filter((k) => !isEmailShaped(k)), 'g');
  emailRe = alternation(keys.filter(isEmailShaped), 'gi');
}

/** Every variant to look for, longest first. */
export const userMaskKeys = (): readonly string[] => keys;

export const userMaskPlaceholders = (): readonly string[] => table.placeholders;

/** What stands in for a matched text: exact first, then lowercase (emails echo in either case). */
export function lookupUserReplacement(text: string): string | undefined {
  return table.replacements.get(text) ?? lowered.get(text.toLowerCase());
}

/** Text with every hidden value replaced; the same text object when nothing is registered. */
export function maskUserValues(text: string): string {
  if (!keys.length || !text) return text;
  const swap = (m: string) => lookupUserReplacement(m) ?? '***';
  const once = plainRe ? text.replace(plainRe, swap) : text;
  return emailRe ? once.replace(emailRe, swap) : once;
}
