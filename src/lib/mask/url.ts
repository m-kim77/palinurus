/** Addresses with their credentials hidden, absolute or relative. */
import { redactUrl } from '../browser/redact';

const RELATIVE_BASE = 'http://relative.invalid';

/** redactUrl for an absolute address, and for a relative one (a Location header, a link's href). */
export function redactAnyUrl(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return redactUrl(url);
  const absolute = redactUrl(`${RELATIVE_BASE}${url.startsWith('/') ? '' : '/'}${url}`);
  if (!absolute.startsWith(RELATIVE_BASE)) return url;
  const rest = absolute.slice(RELATIVE_BASE.length);
  return url.startsWith('/') ? rest : rest.slice(1);
}

const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s"'<>)\]`]+/gi;

/** Every absolute address inside free text with its credentials hidden. */
export function redactUrlsInText(text: string): string {
  return text.replace(URL_IN_TEXT, (u) => redactUrl(u));
}
