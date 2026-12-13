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
const JSON_PAIR = /"((?:[^"\\]|\\.)*)"\s*:\s*("(?:[^"\\]|\\.)*(?:"|$)|[{[]|[^,}\]\s{[][^,}\]\s]*|$)/g;
const LOOSE_LEAF = /"((?:[^"\\]|\\.)*)(?:"|$)(\s*:)?|(?<![\w.])(-?\d+(?:\.\d+)?)/g;

/** Whether a matched JSON string literal ends with an unescaped closing quote. */
function isClosedString(raw: string): boolean {
  if (raw.length < 2 || !raw.endsWith('"')) return false;
  let slashes = 0;
  for (let i = raw.length - 2; i >= 0 && raw[i] === '\\'; i--) slashes++;
  return slashes % 2 === 0;
}

/** Where the object or array opening at [start] ends (exclusive), or -1 when truncated before closing. */
function endOfNested(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return i + 1;
  }
  return -1;
}

function unquoteJsonString(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string') return parsed;
  } catch {
    // Truncated or invalid escape sequence.
  }
  return raw.slice(1, isClosedString(raw) ? -1 : undefined);
}

/** Process whole documents first, then NDJSON, then a scoped loose scan for cut-off JSON. */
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
  const collectLooseSecrets = (slice: string): void => {
    if (!secrets) return;
    try {
      walk(JSON.parse(slice), true, 0);
      return;
    } catch {
      // Fall back to scanning non-key strings and numbers inside the cut-off container.
    }
    LOOSE_LEAF.lastIndex = 0;
    for (let m = LOOSE_LEAF.exec(slice); m; m = LOOSE_LEAF.exec(slice)) {
      if (m[2]) continue;
      if (m[1] !== undefined) {
        const value = unquoteJsonString(m[0]);
        if (value.length >= 4) secrets.add(value);
      } else if (m[3] !== undefined && m[3].length >= 4) {
        secrets.add(m[3]);
      }
    }
  };
  const redactLoose = (raw: string): string | undefined => {
    let out = '';
    let last = 0;
    let changed = false;
    JSON_PAIR.lastIndex = 0;
    for (let m = JSON_PAIR.exec(raw); m; m = JSON_PAIR.exec(raw)) {
      const key = unquoteJsonString(`"${m[1]}"`);
      if (!isSecretName(key)) continue;
      const rawValue = m[2];
      if (rawValue === 'null') continue;
      const valueStart = m.index + m[0].length - rawValue.length;
      changed = true;
      if (!rawValue) {
        return `${out}${raw.slice(last, m.index)}(redacted)`;
      }
      if (rawValue[0] === '{' || rawValue[0] === '[') {
        const end = endOfNested(raw, valueStart);
        if (end < 0) {
          collectLooseSecrets(raw.slice(valueStart));
          return `${out}${raw.slice(last, m.index)}(redacted)`;
        }
        collectLooseSecrets(raw.slice(valueStart, end));
        out += `${raw.slice(last, valueStart)}"(redacted)"`;
        last = end;
        JSON_PAIR.lastIndex = end;
        continue;
      }
      if (rawValue[0] === '"') {
        const value = unquoteJsonString(rawValue);
        if (value.length >= 4) secrets?.add(value);
        if (secrets && /^\s*[[{]/.test(value)) collectLooseSecrets(value);
        if (!isClosedString(rawValue)) return `${out}${raw.slice(last, m.index)}(redacted)`;
        const end = m.index + m[0].length;
        out += `${raw.slice(last, valueStart)}"(redacted)"`;
        last = end;
        JSON_PAIR.lastIndex = end;
        continue;
      }
      const end = m.index + m[0].length;
      const isBool = rawValue === 'true' || rawValue === 'false';
      if (!isBool && rawValue.length >= 4) secrets?.add(rawValue);
      if (end === raw.length && !isBool) return `${out}${raw.slice(last, m.index)}(redacted)`;
      out += `${raw.slice(last, valueStart)}"(redacted)"`;
      last = end;
      JSON_PAIR.lastIndex = end;
    }
    return changed ? out + raw.slice(last) : undefined;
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
      // Fall through to scoped loose redaction for truncated JSON/NDJSON.
    }
    return redactLoose(body);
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
