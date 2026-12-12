/** One header value with its credentials hidden. */
import { isSecretName, redactHeader } from '../browser/redact';
import { redactAnyUrl, redactUrlsInText } from './url';

/** Headers whose value is an address, which can carry a token in its query or fragment. */
const URL_HEADER = /^(referer|location|origin|content-location|refresh|link)$/i;
/** Header names outside the well-known list that still say "credential" (x-amz-security-token, x-session-id…). */
const SECRET_HEADER = /token|secret|api[-_]?key|password|credential|signature|session|(^|-)auth(-|$)/i;

export function maskHeaderValue(name: string, value: string): string {
  if (URL_HEADER.test(name)) return /\s|,|;/.test(value.trim()) ? redactUrlsInText(value) : redactAnyUrl(value.trim());
  const known = redactHeader(name, value);
  if (known !== value) return known;
  return SECRET_HEADER.test(name) || isSecretName(name) ? `(redacted, ${value.length} chars)` : value;
}
