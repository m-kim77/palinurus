/** Free text (a console line, an error message, a status text) with recognisable credentials hidden. */
import { redactUrlsInText } from './url';

const BEARER_IN_TEXT = /\b(bearer\s+[\w.~+/=-]+|basic\s+[A-Za-z0-9+/=]{8,})/gi;
const PAIR_IN_TEXT = /\b([\w-]*(?:password|passwd|secret|token|api[-_]?key|authorization)[\w-]*)(["']?\s*[:=]\s*["']?)(?!\(redacted|%28redacted|••••|bearer\b|basic\b)[^\s"',;&]+/gi;

export function maskFreeText(text: string): string {
  return redactUrlsInText(text)
    .replace(BEARER_IN_TEXT, (m: string) => `${m.split(/\s+/)[0]} (redacted)`)
    .replace(PAIR_IN_TEXT, (_m, name: string, sep: string) => `${name}${sep}(redacted)`);
}
