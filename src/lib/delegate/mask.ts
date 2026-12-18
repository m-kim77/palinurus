/**
 * Masking for what a delegated run keeps and returns (§5): typed values, saved and typed secrets,
 * cookies and tokens never reach the record. Applied when the record is built, so nothing unmasked
 * is stored in the first place.
 */
import { maskSecrets } from '../agent/steps';
import { expandSecretVariants } from '../vault/store';
import { maskFreeText } from '../mask/text';
import { ARG_CHARS } from './limits';

/** Argument names whose value is something typed or a credential: always hidden, wherever they appear. */
const HIDDEN_KEY = /^(?:text|value|values|answer|code|otp)$|pass|secret|token|cookie|auth|api[-_]?key|credential|session/i;
export const HIDDEN = '(hidden)';

export interface RecordMask {
  /** Free text (a result, a note, the answer): known secrets and recognisable credentials hidden. */
  text(s: string): string;
  /** As text(), also hiding these values (typed by a call in the same reply, not known as secrets yet). */
  textWith(s: string, values: readonly string[]): string;
  /** A tool call's arguments with typed values and credentials hidden and long strings cut. */
  args(args: Record<string, unknown>): Record<string, unknown>;
}

/** The text cut to `max` characters, and whether it was. */
export function clip(s: string, max: number): { text: string; cut: boolean } {
  return s.length > max ? { text: `${s.slice(0, max)}…`, cut: true } : { text: s, cut: false };
}

/**
 * A mask over the secrets the run knows of now: `secrets` is read on every use, since a run learns
 * new ones (a value typed into a password field, a vault opened by the user) as it goes.
 */
export function recordMask(secrets: () => readonly string[]): RecordMask {
  const textWith = (s: string, values: readonly string[]): string => {
    const known = [...secrets(), ...expandSecretVariants(values)];
    return maskFreeText(known.length ? maskSecrets(s, known) : s);
  };
  const text = (s: string): string => textWith(s, []);
  const value = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return clip(text(v), ARG_CHARS).text;
    if (depth > 4) return HIDDEN;
    if (Array.isArray(v)) return v.map((x) => value(x, depth + 1));
    if (v && typeof v === 'object') return object(v as Record<string, unknown>, depth + 1);
    return v;
  };
  const object = (o: Record<string, unknown>, depth: number): Record<string, unknown> =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, HIDDEN_KEY.test(k) && v != null && v !== '' ? HIDDEN : value(v, depth)]));
  return { text, textWith, args: (a) => object(a, 0) };
}
