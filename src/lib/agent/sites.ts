// Site limit: the addresses the AI may open. Patterns are hostnames, one per line, where * matches
// anything (also dots): "example.com" is that host only, "*.example.com" its subdomains, "admin-*.example.com"
// a group of them. Without ":port" only the scheme's default port (80/443) is allowed, so a host
// listed for its web pages does not let the AI reach a service on another port of it.

export interface SitePolicy {
  /** Empty: every site except the blocked ones. */
  allow: SitePattern[];
  /** Wins over allow. */
  block: SitePattern[];
}

export interface SitePattern {
  /** As the user wrote it (after trimming), for messages. */
  text: string;
  host: RegExp;
  /** Unset: only the default port of http/https. */
  port?: string;
}

/** One pattern per line or comma; "#" starts a comment; a pasted URL keeps only its host and port. */
export function parseSitePatterns(text: string | undefined): SitePattern[] {
  const out: SitePattern[] = [];
  for (const raw of (text ?? '').split(/[\n,]/)) {
    const line = raw.replace(/#.*/, '').trim().toLowerCase();
    if (!line) continue;
    const hostPort = line.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?].*$/, '');
    const m = /^([^:]+)(?::(\d+))?$/.exec(hostPort);
    if (!m || !m[1]) continue;
    const host = m[1].replace(/\.$/, '');
    const re = new RegExp('^' + host.split('*').map(escapeRe).join('.*') + '$');
    out.push({ text: line, host: re, port: m[2] });
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/** The policy for these settings texts, or undefined when nothing is listed. */
export function makeSitePolicy(allow: string | undefined, block: string | undefined): SitePolicy | undefined {
  const policy = { allow: parseSitePatterns(allow), block: parseSitePatterns(block) };
  return policy.allow.length || policy.block.length ? policy : undefined;
}

function matches(p: SitePattern, host: string, port: string) {
  return p.host.test(host) && (p.port ? p.port === port : port === '');
}

/**
 * Why the AI may not open `url` under `policy`, or undefined when it may.
 * Only http and https pages can be allowed; a URL without a scheme is read as https, like navigate does.
 */
export function siteRefusal(url: string, policy: SitePolicy): string | undefined {
  let target = url.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) target = `https://${target}`;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return `"${url}" is not a valid address.`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `${u.protocol} pages are outside the allowed sites.`;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const where = u.port ? `${host}:${u.port}` : host;
  const blocked = policy.block.find((p) => matches(p, host, u.port));
  if (blocked) return `${where} is excluded (${blocked.text}).`;
  if (policy.allow.length && !policy.allow.some((p) => matches(p, host, u.port))) return `${where} is not one of the allowed sites.`;
  return undefined;
}

export function sitePolicyLines(policy: SitePolicy): string {
  const parts = [];
  if (policy.allow.length) parts.push(`allowed: ${policy.allow.map((p) => p.text).join(', ')}`);
  if (policy.block.length) parts.push(`excluded: ${policy.block.map((p) => p.text).join(', ')}`);
  return parts.join('; ');
}
