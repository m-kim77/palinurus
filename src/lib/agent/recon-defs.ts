/** The recon group's tools (Settings → Developer features → Recon tools): for authorized security testing only. */
import type { ToolDef } from '../providers/types';

export const RECON_TOOLS: ToolDef[] = [
  {
    name: 'resend_request',
    description:
      "Send a recorded request again, with changes, and compare the answer with the recorded one (status, length, differing response headers, changed JSON keys or a text similarity). It is sent by Palinurus with the recorded headers and cookies (values hidden from you stay hidden but are sent as recorded unless you replace or remove them), only to the same site as the original and inside the site limit; redirects are not followed. Anything but GET, HEAD or OPTIONS, and any address or body that reads like paying or deleting, waits for the user's approval. Rate-limited; every resend is recorded as its own request (marked resent, with your note) for list_requests, get_request and another resend. Use it only on sites the user is allowed to test.",
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The id in brackets from list_requests (a resent one works too)' },
        method: { type: 'string', description: 'Another method (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS)' },
        url: { type: 'string', description: 'Another full address on the same site, e.g. with another id in the path' },
        set_headers: { type: 'object', description: 'Header name → value to set or replace, e.g. {"X-User-Id": "2"}' },
        remove_headers: { type: 'array', items: { type: 'string' }, description: 'Header names to leave out, e.g. ["Cookie"] to try without the login' },
        body: { type: 'string', description: 'A whole new body (replaces the recorded one)' },
        set_query: { type: 'object', description: 'Query parameter name → value, or null to remove it' },
        set_json: { type: 'object', description: 'For a JSON body: dotted path → new value, e.g. {"user.id": 2, "items.0.qty": 5}' },
        max_body_chars: { type: 'integer', description: 'Characters of the answer body to return (default 4000, max 40000)' },
        note: { type: 'string', description: 'Free text kept with the recorded resend, to tell attempts apart (e.g. "as user B")' },
        as: { type: 'string', description: 'Send it as another login: the name of an identity the user saved for this site, or "anonymous" (no login). It removes every credential header of the recorded account (Cookie, Authorization, X-Api-Key, X-CSRF-Token and the like) and, for an identity, puts in its cookie and authorization. The URL and body are not rewritten: a credential-named query parameter or top-level body field is left as recorded and the result says the request still carries the recorded account\'s value there (change it with the other options if it matters). You never see the identity\'s values.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'endpoint_map',
    description:
      "The site's endpoints at a glance, from the recorded requests only (sends nothing): grouped by host, method and path template ({id} for numeric, UUID and token-like parts), one line each with count, statuses, query and body field names (never values), response type, whether credentials were sent, and an example request id.",
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Only this host (or part of it)' },
        path_prefix: { type: 'string', description: 'Only paths starting with this, e.g. /api/' },
        include_static: { type: 'boolean', description: 'Also list images, fonts, CSS and scripts (default false: only counted)' },
        offset: { type: 'integer', description: 'Skip this many (for the next page)' },
        limit: { type: 'integer', description: 'Lines per page (default 50, max 200)' },
        run: { type: 'string', description: 'Id of a saved run (from list_requests run="list") to map instead' },
      },
    },
  },
  {
    name: 'check_security_headers',
    description:
      'A passive check of recorded responses (sends nothing): CSP, HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, cookie flags (names only), CORS, caching of answers to requests with credentials, and plain-http resources on an https page. Findings are grouped as likely issue / worth a look / fine, each with the request ids that show it; they are observations to verify, not confirmed vulnerabilities.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: "One request to check (default: the tab's main document)" },
        include_api: { type: 'boolean', description: "Also the recorded XHR/fetch answers of the same site, at most 30 (default true)" },
      },
    },
  },
  {
    name: 'get_storage',
    description:
      "The tab's cookies (HttpOnly ones too, with domain, path, expiry, size and the HttpOnly / Secure / SameSite / partitioned flags) and the local and session storage of the page and of its frames the site limit allows. Reads only, sends nothing. Cookie values and credential-like storage values are hidden unless the user opened the site up; a hidden value says what it looks like (JWT with its header, claim names and dates; hex or base64 of N chars; JSON with its keys). Ends with observations to verify (a session cookie without HttpOnly or Secure, SameSite=None, a token in localStorage, a very long expiry).",
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['cookies', 'local', 'session', 'storage', 'all'], description: 'What to list (default all): storage is local and session storage without cookies' },
        filter: { type: 'string', description: 'Only names containing this' },
        max_value_chars: { type: 'integer', description: 'Characters of each shown value (default 200, max 4000)' },
        offset: { type: 'integer', description: 'Skip this many rows (for the next page)' },
        limit: { type: 'integer', description: 'Rows per page (default 50, max 200)' },
      },
    },
  },
  {
    name: 'search_sources',
    description:
      "Search the scripts the page loaded (external and inline, read from what the browser already has; nothing is fetched). Matches are grouped by script with line, column and surrounding text; use get_source with the script id to read around one. Presets: endpoints (URL paths, fetch/XHR/WebSocket addresses), secrets (key-shaped strings and credential-named values, shown as kind plus first 4 and last 2 characters unless the user opened the site up), sinks (innerHTML, document.write, eval, message listeners, location assignments), comments (TODO/FIXME, debug flags), sourcemaps. Matches inside hidden values are left out. Results are leads to verify.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to find (case-insensitive), or a regular expression with regex: true' },
        regex: { type: 'boolean', description: 'Read query as a regular expression (default false)' },
        preset: { type: 'string', enum: ['endpoints', 'secrets', 'sinks', 'comments', 'sourcemaps'], description: 'A ready-made search instead of a query' },
        context: { type: 'integer', description: 'Characters shown on each side of a match (default 80, max 300); a match longer than 200 characters is shown cut' },
        max_matches: { type: 'integer', description: 'Matches shown in all (default 30, max 200; at most about 30000 characters of matches); the total is reported either way' },
        url_filter: { type: 'string', description: 'Only scripts whose address contains this' },
        include_inline: { type: 'boolean', description: 'Also inline <script> elements (default true)' },
      },
    },
  },
  {
    name: 'get_source',
    description: 'Read a stretch of a loaded script around a line and column, numbered; a minified line is pretty-printed around the column (broken on ; { }). Reads only. Secrets in it are shortened unless the user opened the site up.',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'A script id from the latest search_sources, e.g. s3' },
        url: { type: 'string', description: 'Or the address of a loaded script' },
        line: { type: 'integer', description: '1-based line (default 1)' },
        column: { type: 'integer', description: '1-based column (default 1); matters for a minified line' },
        before: { type: 'integer', description: 'Lines before (default 20, max 200)' },
        after: { type: 'integer', description: 'Lines after (default 20, max 200)' },
      },
    },
  },
  {
    name: 'list_sockets',
    description: "The tab's WebSocket and server-sent event connections recorded while the panel was open: address, status, open/close times, frames sent and received, last activity. Reads only. Sending frames is not possible with these tools.",
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_frames',
    description: 'The recorded frames of one connection from list_sockets: direction, time, opcode or event name, and payload (text up to 4 KB kept; larger and binary frames by length and a short prefix). Credential fields of JSON payloads are hidden unless the user opened the site up. Reads only; sending frames is not possible.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Connection id from list_sockets, e.g. ws1' },
        direction: { type: 'string', enum: ['sent', 'received', 'all'], description: 'Only one direction (default all)' },
        filter: { type: 'string', description: 'Only frames whose shown payload contains this' },
        offset: { type: 'integer', description: 'Skip this many frames (for the next page)' },
        limit: { type: 'integer', description: 'Frames per page (default 50, max 200)' },
        max_chars: { type: 'integer', description: 'Characters per frame (default 500, max 4000)' },
      },
      required: ['id'],
    },
  },
  {
    name: 'compare_access',
    description:
      "Resend recorded GET/HEAD requests as another login and compare: each id is sent through resend_request's path (same site, site limit, rate limit, approval where needed, recorded) as the identity the user saved, or as anonymous, and you get a table: original status and length, new status and length, and a verdict (same data came back / different / denied / redirected to login / error), with the JSON key diff of the first differing ones. Other methods are listed as skipped: resend them one by one with resend_request and as. You never see the identity's values; a missing identity is an error that says how the user adds one.",
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '1 to 20 request ids from list_requests' },
        as: { type: 'string', description: 'An identity name the user saved for this site, or "anonymous"' },
        max_body_chars: { type: 'integer', description: 'Characters of each JSON key diff shown (default 40000, max 40000). Bodies are always compared whole and never shown in the table; lengths are in bytes.' },
      },
      required: ['ids', 'as'],
    },
  },
];

/** The recon tools that send nothing to the site. */
export const RECON_READ_ONLY = ['endpoint_map', 'check_security_headers', 'get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames'];

/** Every recon tool name, for the group switch. */
export const RECON_TOOL_NAMES = new Set(RECON_TOOLS.map((d) => d.name));
