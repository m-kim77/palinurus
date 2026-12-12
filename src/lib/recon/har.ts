/**
 * HAR 1.2 from recorded requests. Credential values are masked unless the request's site is one the
 * user opened up (rawRequestSites) or masking is switched off; the file says which in its comments.
 */
import type { NetEntry } from '../browser/network';
import { USER_UNMASKED, entryPolicy, shownEntry, type MaskPolicy } from '../mask';

export interface HarOptions {
  /** Sites whose values stay as recorded (Settings → rawRequestSites). */
  rawSites: readonly string[];
  /** Default true. false keeps every value: the user switched "Hide secrets" off. */
  mask?: boolean;
}

interface HarNameValue {
  name: string;
  value: string;
}

export interface HarEntry {
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    headers: HarNameValue[];
    queryString: HarNameValue[];
    cookies: HarNameValue[];
    headersSize: number;
    bodySize: number;
    postData?: { mimeType: string; text: string };
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    headers: HarNameValue[];
    cookies: HarNameValue[];
    content: { size: number; mimeType: string; text?: string; encoding?: string; comment?: string };
    redirectURL: string;
    headersSize: number;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: { send: number; wait: number; receive: number };
  comment?: string;
  _resourceType: string;
  _palinurusAction: string | null;
  _palinurusResentFrom?: string;
  _palinurusNote?: string;
}

export interface Har {
  log: {
    version: '1.2';
    creator: { name: string; version: string };
    pages: never[];
    entries: HarEntry[];
    comment: string;
  };
}

const CREATOR_VERSION = '0.1.0';
const HTTP_VERSION = 'HTTP/1.1';
const UNKNOWN_SIZE = -1;

const pairs = (h?: Record<string, string>): HarNameValue[] => Object.entries(h ?? {}).map(([name, value]) => ({ name, value: String(value) }));

function queryOf(url: string): HarNameValue[] {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function headerValue(h: Record<string, string>, name: string): string {
  return Object.entries(h).find(([k]) => k.toLowerCase() === name)?.[1] ?? '';
}

function harEntry(recorded: NetEntry, policy: MaskPolicy): HarEntry {
  const e = shownEntry(recorded, policy);
  const masked = !policy.raw;
  const elapsed = Math.max(0, (e.endedAt ?? e.startedAt) - e.startedAt);
  const truncated = e.bodyTruncated ? { comment: 'truncated: the body was cut at the recording limit (256 KB)' } : {};
  const content = {
    size: e.responseBody?.length ?? 0,
    mimeType: e.mimeType ?? '',
    ...(e.responseBody != null ? { text: e.responseBody } : {}),
    ...(e.responseBodyBase64 ? { encoding: 'base64' } : {}),
    ...truncated,
  };
  return {
    startedDateTime: new Date(e.startedAt).toISOString(),
    time: elapsed,
    request: {
      method: e.method,
      url: e.url,
      httpVersion: HTTP_VERSION,
      headers: pairs(e.requestHeaders),
      queryString: queryOf(e.url),
      cookies: [],
      headersSize: UNKNOWN_SIZE,
      bodySize: e.postData?.length ?? 0,
      ...(e.postData ? { postData: { mimeType: headerValue(e.requestHeaders, 'content-type'), text: e.postData } } : {}),
    },
    response: {
      status: e.status ?? 0,
      statusText: e.statusText ?? e.errorText ?? '',
      httpVersion: HTTP_VERSION,
      headers: pairs(e.responseHeaders),
      cookies: [],
      content,
      redirectURL: e.redirectedTo ?? '',
      headersSize: UNKNOWN_SIZE,
      bodySize: e.encodedSize ?? UNKNOWN_SIZE,
    },
    cache: {},
    timings: { send: 0, wait: elapsed, receive: 0 },
    comment: masked ? 'Credential values (cookies, authorization and token headers, secret fields) masked.' : 'Values as recorded (not masked).',
    _resourceType: e.resourceType,
    _palinurusAction: e.actionLabel ?? null,
    ...(e.resentFrom ? { _palinurusResentFrom: e.resentFrom } : {}),
    ...(e.resendNote ? { _palinurusNote: e.resendNote } : {}),
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function logComment(entries: readonly NetEntry[], opts: HarOptions): string {
  if (opts.mask === false) return 'Exported by Palinurus. Values are not masked: this file may hold cookies, tokens and passwords.';
  const raw = [...new Set(entries.filter((e) => policyOf(e, opts).raw).map((e) => hostOf(e.url)))].filter(Boolean);
  const kept = raw.length ? ` Values were kept as recorded for ${raw.join(', ')} (sites the user opened up in Settings).` : '';
  return `Exported by Palinurus. Credential values (cookies, authorization and token headers, secret fields in addresses and bodies) were masked.${kept} Recognisable credentials in free text are masked too.`;
}

/** One request's policy: its own address, its resend source, and never raw when sent as an identity. */
const policyOf = (e: NetEntry, opts: HarOptions): MaskPolicy => entryPolicy(e, { rawSites: opts.rawSites });

/** The requests as a HAR 1.2 document. */
export function buildHar(entries: readonly NetEntry[], opts: HarOptions): Har {
  const masking = opts.mask !== false;
  return {
    log: {
      version: '1.2',
      creator: { name: 'Palinurus', version: CREATOR_VERSION },
      pages: [],
      entries: entries.map((e) => harEntry(e, masking ? policyOf(e, opts) : USER_UNMASKED)),
      comment: logComment(entries, opts),
    },
  };
}
