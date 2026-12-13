/** Credential masking for recorded traffic, free of browser APIs so pure modules and tests can use it. */

/** Names of fields that hold credentials: their values never go to the model. */
const SECRET_KEY = /password|passwd|passcode|secret|token|api[_-]?key|apikey|authorization|credential|session[_-]?id|cvc|cvv|card[_-]?number|^ssn$|^pwd$|^pass$|^pin$|^otp$/i;

/** Headers that carry credentials keep only their scheme and length: the model needs to know they were sent, not what they are. */
export function redactHeader(name: string, value: string): string {
  if (!/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i.test(name)) return value;
  const scheme = /^(bearer|basic|digest|token)\s+/i.exec(value)?.[1];
  return `${scheme ? scheme + ' ' : ''}(redacted, ${value.length} chars)`;
}

/** Whether a field, parameter or header of this name holds a credential. */
export function isSecretName(name: string): boolean {
  return SECRET_KEY.test(name);
}

/** The URL with its credentials replaced: password/token-like query and fragment parameters, and user:password@. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SECRET_KEY.test(k)) {
        u.searchParams.set(k, '(redacted)');
        changed = true;
      }
    }
    if (u.username || u.password) {
      u.username = 'redacted';
      u.password = '';
      changed = true;
    }
    // OAuth implicit flows return tokens in the fragment (#access_token=…).
    if (u.hash.includes('=')) {
      const params = new URLSearchParams(u.hash.slice(1));
      const secret = [...params.keys()].filter((k) => SECRET_KEY.test(k));
      for (const k of secret) params.set(k, '(redacted)');
      if (secret.length) {
        u.hash = params.toString();
        changed = true;
      }
    }
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

/** Parts of a multipart form whose field name is a credential's, with the value replaced. */
function redactMultipart(body: string): string {
  return body.replace(/(content-disposition:\s*form-data;\s*name="([^"]*)"[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n)([\s\S]*?)(?=\r?\n--)/gi, (part: string, head: string, name: string) =>
    SECRET_KEY.test(name) ? `${head}(redacted)` : part,
  );
}

const MAX_EMBEDDED_JSON = 4;

/** Process whole documents first, then NDJSON. Never expose a fragment we cannot parse safely. */
function jsonBody(body: string, secrets?: Set<string>): string | undefined {
  const text = body.trim().replace(/^\)\]\}',?\s*/, '');
  if (!/^[[{]/.test(text)) return undefined;
  const walk = (value: unknown, secret = false, depth = 0): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, secret, depth));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => {
        const hide = item != null && isSecretName(key);
        const cleaned = walk(item, secret || hide, depth);
        return [key, hide ? '(redacted)' : cleaned];
      }));
    }
    if (secret && (typeof value === 'string' || typeof value === 'number') && String(value).length >= 4)
      secrets?.add(String(value));
    if (typeof value === 'string' && depth < MAX_EMBEDDED_JSON && /^\s*[[{]/.test(value)) {
      let inner: unknown;
      try {
        inner = JSON.parse(value);
      } catch {
        return value;
      }
      const cleaned = JSON.stringify(walk(inner, secret, depth + 1));
      if (cleaned !== JSON.stringify(inner)) return cleaned;
    }
    return value;
  };
  const clean = (doc: string) => {
    const parsed = JSON.parse(doc);
    const masked = JSON.stringify(walk(parsed));
    return masked === JSON.stringify(parsed) ? doc : masked;
  };
  try {
    const result = clean(text);
    return result === text ? body : result;
  } catch {
    try {
      if (text.includes('\n')) return text.split('\n').map((line) => line.trim() ? clean(line) : line).join('\n');
    } catch {
      // A partial record can also contain an echo of a secret from another line.
    }
    return '(redacted)';
  }
}

/** A JSON, URL-encoded or multipart form body with the values of credential fields replaced. Other text is returned as it is. */
export function redactBody(body: string): string {
  const text = body.trim();
  const json = jsonBody(body);
  if (json !== undefined) return json;
  if (/content-disposition:\s*form-data/i.test(text)) return redactMultipart(body);
  if (/^[\w.%[\]-]+=[^&\s]*(&[\w.%[\]-]+=[^&\s]*)*$/.test(text)) {
    return text
      .split('&')
      .map((pair) => {
        const i = pair.indexOf('=');
        let key = pair.slice(0, i);
        try {
          key = decodeURIComponent(key);
        } catch {
          // keep it encoded
        }
        return SECRET_KEY.test(key) ? `${pair.slice(0, i)}=(redacted)` : pair;
      })
      .join('&');
  }
  return body;
}

/** Include leaves under a credential container, even when repeated in a different record. */
export function secretValuesInJson(body: string): string[] {
  const values = new Set<string>();
  const start = body.search(/[[{]/);
  if (start >= 0) jsonBody(body.slice(start), values);
  return [...values];
}
