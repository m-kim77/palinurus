/** Free text (a console line, an error message, a status text) with recognisable credentials hidden. */
import { secretSpans } from '../recon/sources';
import { redactUrlsInText } from './url';

const BEARER_IN_TEXT = /\b(bearer\s+[\w.~+/=-]+|basic\s+[A-Za-z0-9+/=]{8,})/gi;
const PAIR_IN_TEXT = /(?<![\w-])([\w-]{0,64}?(?:password|passwd|secret|token|api[-_]?key|authorization)[\w-]{0,64})(["']?\s*[:=]\s*["']?)(?!\(redacted|%28redacted|••••|bearer\b|basic\b)[^\s"',;&]+/gi;

/** An <input> tag that holds a password or a code: its value attribute is a secret. */
const INPUT_TAG = /<input\b[^>]*>/gi;
const SECRET_INPUT = /\b(?:type|name|id|autocomplete)\s*=\s*["']?[^"'\s>]*(?:password|passwd|secret|token|one-time-code)/i;
const VALUE_ATTR = /(\bvalue\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/i;

function maskSecretInputs(text: string): string {
  return text.replace(INPUT_TAG, (tag) => (SECRET_INPUT.test(tag) ? tag.replace(VALUE_ATTR, (_m, lead: string) => `${lead}"(redacted)"`) : tag));
}

/** A value an earlier step already hid. */
const ALREADY_HIDDEN = /^(?:\(redacted|%28redacted|••••)/;

/** Secrets written into code (a page's scripts, a JavaScript body): credential-named values and key-shaped strings. */
function maskCodeSecrets(text: string): string {
  return secretSpans(text)
    .filter((sp) => !ALREADY_HIDDEN.test(text.slice(sp.start, sp.end)))
    .reduceRight((out, sp) => `${out.slice(0, sp.start)}(redacted)${out.slice(sp.end)}`, text);
}

export function maskFreeText(text: string): string {
  return redactUrlsInText(maskCodeSecrets(maskSecretInputs(text)))
    .replace(BEARER_IN_TEXT, (m: string) => `${m.split(/\s+/)[0]} (redacted)`)
    .replace(PAIR_IN_TEXT, (_m, name: string, sep: string) => `${name}${sep}(redacted)`);
}
