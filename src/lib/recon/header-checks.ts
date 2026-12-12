/**
 * check_security_headers: a passive look at recorded responses. One table of small pure checks;
 * each reads one response and says what it saw. Findings are observations to verify, never
 * confirmed vulnerabilities, and cookie values are never part of them.
 */

export type Verdict = 'issue' | 'look' | 'fine';

export interface ObservedResponse {
  id: string;
  url: string;
  resourceType: string;
  status?: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  /** The address of the page the responses belong to (for mixed content). */
  pageUrl?: string;
}

export interface FindingDraft {
  verdict: Verdict;
  seen: string;
  why: string;
}

export interface Finding extends FindingDraft {
  check: string;
  ids: string[];
}

export interface HeaderCheck {
  id: string;
  run(r: ObservedResponse): FindingDraft[];
}

/** 180 days: shorter HSTS is commonly reported as weak. */
const HSTS_MIN_SECONDS = 15_552_000;
const ACTIVE_TYPES = new Set(['Document', 'Script', 'Stylesheet', 'XHR', 'Fetch', 'EventSource', 'WebSocket', 'Other']);
const WEAK_REFERRER = new Set(['unsafe-url', 'no-referrer-when-downgrade']);

function header(h: Record<string, string>, name: string): string | undefined {
  const hit = Object.entries(h).find(([k]) => k.toLowerCase() === name);
  return hit ? String(hit[1]) : undefined;
}

const isDocument = (r: ObservedResponse) => r.resourceType === 'Document';
const isHttps = (url: string) => url.startsWith('https:');
const fine = (seen: string): FindingDraft => ({ verdict: 'fine', seen, why: '' });

/** CSP directives by name, each with its source list. */
function cspDirectives(csp: string): Map<string, string[]> {
  return new Map(
    csp
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((parts) => parts[0])
      .map(([name, ...sources]) => [name.toLowerCase(), sources.map((s) => s.toLowerCase())]),
  );
}

function cspCheck(r: ObservedResponse): FindingDraft[] {
  if (!isDocument(r)) return [];
  const csp = header(r.responseHeaders, 'content-security-policy');
  if (!csp) return [{ verdict: 'look', seen: 'No Content-Security-Policy header.', why: 'Without a CSP, an injected script runs with nothing to stop it; it does not make a page vulnerable by itself.' }];
  const d = cspDirectives(csp);
  const scripts = d.get('script-src') ?? d.get('default-src') ?? [];
  const out: FindingDraft[] = [];
  if (scripts.includes("'unsafe-inline'")) out.push({ verdict: 'look', seen: "CSP allows 'unsafe-inline' scripts.", why: 'Inline script is what most injected markup uses, so the policy does little against XSS.' });
  if (scripts.includes("'unsafe-eval'")) out.push({ verdict: 'look', seen: "CSP allows 'unsafe-eval'.", why: 'eval-like calls can turn injected strings into code.' });
  const wild = scripts.filter((s) => s === '*' || s === 'https:' || s === 'http:' || s === 'data:');
  if (wild.length) out.push({ verdict: 'look', seen: `CSP script sources include ${wild.join(' ')}.`, why: 'A wildcard source lets scripts load from any host an attacker can put a file on.' });
  if (!d.has('frame-ancestors')) out.push({ verdict: 'look', seen: 'CSP has no frame-ancestors directive.', why: 'Framing is then controlled by X-Frame-Options alone (see that check).' });
  return out.length ? out : [fine('Content-Security-Policy present, without unsafe-inline, unsafe-eval or wildcard script sources, with frame-ancestors.')];
}

function hstsCheck(r: ObservedResponse): FindingDraft[] {
  if (!isDocument(r) || !isHttps(r.url)) return [];
  const hsts = header(r.responseHeaders, 'strict-transport-security');
  if (!hsts) return [{ verdict: 'look', seen: 'No Strict-Transport-Security header.', why: 'A first visit over plain http can be intercepted and kept on http.' }];
  const maxAge = Number(/max-age\s*=\s*"?(\d+)/i.exec(hsts)?.[1] ?? 0);
  if (maxAge < HSTS_MIN_SECONDS) return [{ verdict: 'look', seen: `Strict-Transport-Security max-age=${maxAge}.`, why: 'A short max-age lets the protection lapse between visits (180 days or more is usual).' }];
  return [fine(`Strict-Transport-Security max-age=${maxAge}.`)];
}

function frameCheck(r: ObservedResponse): FindingDraft[] {
  if (!isDocument(r)) return [];
  const xfo = header(r.responseHeaders, 'x-frame-options')?.trim().toUpperCase();
  const csp = header(r.responseHeaders, 'content-security-policy');
  if (csp && cspDirectives(csp).has('frame-ancestors')) return [fine('Framing is limited by CSP frame-ancestors.')];
  if (xfo === 'DENY' || xfo === 'SAMEORIGIN') return [fine(`X-Frame-Options: ${xfo}.`)];
  if (xfo) return [{ verdict: 'look', seen: `X-Frame-Options: ${xfo} (not DENY or SAMEORIGIN).`, why: 'Browsers ignore other values, so the page can be framed.' }];
  return [{ verdict: 'look', seen: 'Neither X-Frame-Options nor CSP frame-ancestors.', why: 'The page can be put in a frame on another site; check whether it has actions worth clickjacking.' }];
}

function nosniffCheck(r: ObservedResponse): FindingDraft[] {
  const v = header(r.responseHeaders, 'x-content-type-options')?.trim().toLowerCase();
  if (v === 'nosniff') return [fine('X-Content-Type-Options: nosniff.')];
  return [{ verdict: 'look', seen: v ? `X-Content-Type-Options: ${v}.` : 'No X-Content-Type-Options: nosniff.', why: 'Browsers may guess the type of a response and run it as script or HTML.' }];
}

function referrerCheck(r: ObservedResponse): FindingDraft[] {
  if (!isDocument(r)) return [];
  const v = header(r.responseHeaders, 'referrer-policy')?.trim().toLowerCase();
  if (!v) return [{ verdict: 'look', seen: 'No Referrer-Policy header.', why: "The browser default (strict-origin-when-cross-origin) applies; addresses with tokens in them may still leak to the same site's other pages." }];
  const weakest = v.split(',').map((x) => x.trim()).pop() ?? v;
  if (WEAK_REFERRER.has(weakest)) return [{ verdict: 'look', seen: `Referrer-Policy: ${v}.`, why: 'Full addresses, with any tokens in their query, are sent to other sites.' }];
  return [fine(`Referrer-Policy: ${v}.`)];
}

function permissionsCheck(r: ObservedResponse): FindingDraft[] {
  if (!isDocument(r)) return [];
  if (header(r.responseHeaders, 'permissions-policy')) return [fine('Permissions-Policy present.')];
  return [{ verdict: 'look', seen: 'No Permissions-Policy header.', why: 'Embedded frames may ask for camera, microphone or location; low impact on its own.' }];
}

/** Cookie names and flags only: the value is cut off before anything is kept. */
function cookieFlags(line: string): { name: string; httpOnly: boolean; secure: boolean; sameSite?: string } {
  const [pair, ...attrs] = line.split(';');
  const name = pair.split('=')[0].trim();
  const lowerAttrs = attrs.map((a) => a.trim().toLowerCase());
  const sameSite = lowerAttrs.find((a) => a.startsWith('samesite='))?.slice('samesite='.length);
  return { name, httpOnly: lowerAttrs.includes('httponly'), secure: lowerAttrs.includes('secure'), sameSite };
}

function cookieCheck(r: ObservedResponse): FindingDraft[] {
  const raw = header(r.responseHeaders, 'set-cookie');
  if (!raw) return [];
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map(cookieFlags)
    .map((c): FindingDraft => {
      const flags = `HttpOnly ${c.httpOnly ? 'yes' : 'no'}, Secure ${c.secure ? 'yes' : 'no'}, SameSite ${c.sameSite ?? 'not set'}`;
      const seen = `Cookie "${c.name}" set with ${flags}.`;
      if (c.sameSite === 'none' && !c.secure) return { verdict: 'issue', seen, why: 'SameSite=None without Secure is rejected by browsers, or sent cross-site over plain http by old ones.' };
      if (!c.httpOnly || (!c.secure && isHttps(r.url))) return { verdict: 'look', seen, why: 'A session cookie without HttpOnly can be read by script; without Secure it can travel over plain http. Check whether this one matters.' };
      return fine(seen);
    });
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function corsCheck(r: ObservedResponse): FindingDraft[] {
  const acao = header(r.responseHeaders, 'access-control-allow-origin')?.trim();
  if (!acao) return [];
  const creds = header(r.responseHeaders, 'access-control-allow-credentials')?.trim().toLowerCase() === 'true';
  const origin = header(r.requestHeaders, 'origin')?.trim();
  const seen = `Access-Control-Allow-Origin: ${acao}${creds ? ' with Access-Control-Allow-Credentials: true' : ''}${origin ? ` (request Origin: ${origin})` : ''}.`;
  if (acao === 'null' && creds) return [{ verdict: 'issue', seen, why: 'Sandboxed frames and local files send Origin: null, so any page can read this with the user\'s cookies. Verify with Origin: null.' }];
  if (creds && origin && acao === origin && origin !== originOf(r.url)) {
    return [{ verdict: 'issue', seen, why: 'A foreign Origin is echoed back with credentials allowed: if any origin is echoed, any site can read this response as the user. Verify by resending with another Origin.' }];
  }
  if (acao === '*') return [{ verdict: 'look', seen, why: creds ? 'Browsers refuse * with credentials, so this is a misconfiguration to look at.' : 'Any site can read this response, but without the user\'s cookies; fine for public data.' }];
  return [fine(seen)];
}

function cacheCheck(r: ObservedResponse): FindingDraft[] {
  const credentialed = !!(header(r.requestHeaders, 'cookie') || header(r.requestHeaders, 'authorization'));
  if (!credentialed || (r.status != null && (r.status < 200 || r.status >= 300))) return [];
  const cc = (header(r.responseHeaders, 'cache-control') ?? '').toLowerCase();
  const seen = `Response to a request with credentials has Cache-Control: ${cc || '(none)'}.`;
  if (/\bpublic\b|s-maxage/.test(cc)) return [{ verdict: 'issue', seen, why: "A shared cache (CDN, proxy) may store one user's answer and serve it to another." }];
  if (!/no-store|private/.test(cc)) return [{ verdict: 'look', seen, why: 'Without private or no-store, caches decide for themselves whether to keep a personal answer.' }];
  return [fine(seen)];
}

function mixedContentCheck(r: ObservedResponse): FindingDraft[] {
  if (!r.pageUrl || !isHttps(r.pageUrl) || !r.url.startsWith('http:')) return [];
  const active = ACTIVE_TYPES.has(r.resourceType);
  return [
    {
      verdict: active ? 'issue' : 'look',
      seen: `${r.resourceType} loaded over plain http on an https page: ${r.url.slice(0, 120)}.`,
      why: active ? 'Anyone on the network can change what this request returns.' : 'Passive content over http can be swapped or watched.',
    },
  ];
}

/** Every check, in the order findings are listed. */
export const HEADER_CHECKS: readonly HeaderCheck[] = [
  { id: 'csp', run: cspCheck },
  { id: 'hsts', run: hstsCheck },
  { id: 'x-frame-options', run: frameCheck },
  { id: 'x-content-type-options', run: nosniffCheck },
  { id: 'referrer-policy', run: referrerCheck },
  { id: 'permissions-policy', run: permissionsCheck },
  { id: 'cookies', run: cookieCheck },
  { id: 'cors', run: corsCheck },
  { id: 'cache-credentialed', run: cacheCheck },
  { id: 'mixed-content', run: mixedContentCheck },
];

/** Every check run on every response; the same observation on several responses is one finding with all their ids. */
export function runHeaderChecks(responses: readonly ObservedResponse[], checks: readonly HeaderCheck[] = HEADER_CHECKS): Finding[] {
  const merged = new Map<string, Finding>();
  for (const check of checks) {
    for (const r of responses) {
      for (const f of check.run(r)) {
        const key = `${check.id}\n${f.verdict}\n${f.seen}`;
        const prev = merged.get(key);
        merged.set(key, prev ? { ...prev, ids: [...new Set([...prev.ids, r.id])] } : { ...f, check: check.id, ids: [r.id] });
      }
    }
  }
  return [...merged.values()];
}

const GROUPS: readonly { verdict: Verdict; title: string }[] = [
  { verdict: 'issue', title: 'Likely issue (verify before reporting)' },
  { verdict: 'look', title: 'Worth a look' },
  { verdict: 'fine', title: 'Fine' },
];

/** The findings grouped by verdict, with what was seen, why it can matter and the request ids that show it. */
export function findingsText(findings: readonly Finding[], responseCount: number): string {
  const head = `Read from ${responseCount} recorded response${responseCount === 1 ? '' : 's'}. No request was sent. These are observations to verify, not confirmed vulnerabilities.`;
  const groups = GROUPS.map(({ verdict, title }) => {
    const list = findings.filter((f) => f.verdict === verdict);
    if (!list.length) return '';
    const lines = list.map((f) => `- [${f.check}] ${f.seen}${f.why ? ` ${f.why}` : ''} [${f.ids.join(', ')}]`);
    return [`${title}:`, ...lines].join('\n');
  }).filter(Boolean);
  return [head, ...groups].join('\n\n');
}
