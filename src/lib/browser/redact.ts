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

/** A JSON, URL-encoded or multipart form body with the values of credential fields replaced. Other text is returned as it is. */
export function redactBody(body: string): string {
  const text = body.trim();
  if (/content-disposition:\s*form-data/i.test(text)) return redactMultipart(body);
  if (/^[[{]/.test(text)) {
    try {
      let changed = false;
      const walk = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object')
          return Object.fromEntries(
            Object.entries(v).map(([k, x]) => {
              if (!SECRET_KEY.test(k) || x == null || typeof x === 'object') return [k, walk(x)];
              changed = true;
              return [k, '(redacted)'];
            }),
          );
        return v;
      };
      const out = JSON.stringify(walk(JSON.parse(text)));
      return changed ? out : body;
    } catch {
      // not JSON after all
    }
  }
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

/** Shortest credential value worth hiding elsewhere: shorter ones would blank ordinary words. */
const MIN_SECRET_VALUE = 4;

/** Values a JSON body carries under credential-named keys, to hide them wherever they appear again. */
export function secretValuesInJson(body: string): string[] {
  const text = body.trim();
  const start = text.search(/[[{]/);
  if (start < 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k) && (typeof x === 'string' || typeof x === 'number') && String(x).length >= MIN_SECRET_VALUE) out.push(String(x));
      else walk(x);
    }
  };
  walk(parsed);
  return out;
}
