import { debuggerManager } from './debugger';
import { t } from '../i18n';

export interface NetEntry {
  key: string;
  requestId: string;
  tabId: number;
  /** Agent action that triggered this request, if any. */
  actionId?: number;
  actionLabel?: string;
  method: string;
  url: string;
  resourceType: string;
  startedAt: number;
  endedAt?: number;
  requestHeaders: Record<string, string>;
  postData?: string;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  encodedSize?: number;
  responseBody?: string;
  responseBodyBase64?: boolean;
  bodyNote?: string;
  /** The response body was cut at the recording limit. */
  bodyTruncated?: boolean;
  /** resend_request: the id of the recorded request this one was resent from. */
  resentFrom?: string;
  /** resend_request: the model's note, to tell attempts apart. */
  resendNote?: string;
  failed?: boolean;
  errorText?: string;
  redirectedTo?: string;
  fromCache?: boolean;
}

export interface ActionMark {
  id: number;
  label: string;
  startedAt: number;
  /** The tab the action ran in; requests of other tabs are not attributed to it. */
  tabId?: number;
}

const BODY_TYPES = new Set(['XHR', 'Fetch', 'Document', 'EventSource', 'WebSocket', 'Other']);
const MAX_BODY = 256 * 1024;
const MAX_ENTRIES = 3000;
/** Requests that start up to this long after an action finishes are attributed to it. */
const ACTION_TAIL_MS = 2500;
/** A request older than this no longer counts as "in flight" for settling (long-polling, streams). */
const INFLIGHT_MAX_AGE_MS = 8000;
const MAX_EXTRA = 500;

type Listener = () => void;

export class NetworkLog {
  entries: NetEntry[] = [];
  actions: ActionMark[] = [];
  recording = true;
  private byKey = new Map<string, NetEntry>();
  private redirects = new Map<string, number>();
  private current: { mark: ActionMark; until: number } | null = null;
  private listeners = new Set<Listener>();
  private notifyScheduled = false;
  private inflight = new Map<number, Map<string, number>>();
  private nextActionId = 1;
  /** *ExtraInfo events may arrive before the main event; buffer them. */
  private extraReq = new Map<string, Record<string, string>>();
  private extraRes = new Map<string, Record<string, string>>();

  constructor() {
    debuggerManager.onEvent((tabId, method, params) => this.handle(tabId, method, params));
    debuggerManager.onDetach((tabId) => this.inflight.delete(tabId));
  }

  subscribe(l: Listener) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  private notify() {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    setTimeout(() => {
      this.notifyScheduled = false;
      for (const l of this.listeners) l();
    }, 100);
  }

  beginAction(label: string, tabId?: number): number {
    const mark: ActionMark = { id: this.nextActionId++, label, startedAt: Date.now(), tabId };
    this.actions.push(mark);
    this.current = { mark, until: Infinity };
    this.notify();
    return mark.id;
  }

  endAction(id: number) {
    if (this.current?.mark.id === id) this.current.until = Date.now() + ACTION_TAIL_MS;
  }

  inflightCount(tabId: number) {
    const set = this.inflight.get(tabId);
    if (!set) return 0;
    const cutoff = Date.now() - INFLIGHT_MAX_AGE_MS;
    for (const [id, at] of set) if (at < cutoff) set.delete(id);
    return set.size;
  }

  /**
   * Adds a request the extension made itself (resend_request), which the tab's debugger never sees.
   * Recorded even while recording is paused: the model needs its id to look at it again.
   */
  record(entry: NetEntry) {
    this.byKey.set(entry.key, entry);
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      const removed = this.entries.splice(0, this.entries.length - MAX_ENTRIES);
      for (const r of removed) this.byKey.delete(r.key);
    }
    this.notify();
  }

  clear() {
    this.entries = [];
    this.actions = [];
    this.byKey.clear();
    this.redirects.clear();
    this.extraReq.clear();
    this.extraRes.clear();
    this.notify();
  }

  private track(tabId: number, requestId: string, on: boolean) {
    let set = this.inflight.get(tabId);
    if (!set) this.inflight.set(tabId, (set = new Map()));
    if (on) set.set(requestId, Date.now());
    else {
      set.delete(requestId);
      this.redirects.delete(requestId);
    }
  }

  private remember(map: Map<string, Record<string, string>>, id: string, headers: Record<string, string>) {
    if (!this.recording) return;
    map.set(id, headers);
    if (map.size > MAX_EXTRA) map.delete(map.keys().next().value!);
  }

  private keyFor(requestId: string) {
    const n = this.redirects.get(requestId) ?? 0;
    return n ? `${requestId}#${n}` : requestId;
  }

  private handle(tabId: number, method: string, p: any) {
    switch (method) {
      case 'Network.requestWillBeSent': {
        if (p.redirectResponse) {
          const prev = this.byKey.get(this.keyFor(p.requestId));
          if (prev) {
            prev.status = p.redirectResponse.status;
            prev.statusText = p.redirectResponse.statusText;
            prev.responseHeaders = p.redirectResponse.headers;
            prev.mimeType = p.redirectResponse.mimeType;
            prev.redirectedTo = p.request.url;
            prev.endedAt = Date.now();
          }
          this.redirects.set(p.requestId, (this.redirects.get(p.requestId) ?? 0) + 1);
        }
        this.track(tabId, p.requestId, true);
        if (!this.recording) return;
        if (p.request.url.startsWith('data:')) return;
        const now = Date.now();
        const act = this.current && now <= this.current.until && (this.current.mark.tabId == null || this.current.mark.tabId === tabId) ? this.current.mark : undefined;
        const entry: NetEntry = {
          key: this.keyFor(p.requestId),
          requestId: p.requestId,
          tabId,
          actionId: act?.id,
          actionLabel: act?.label,
          method: p.request.method,
          url: p.request.url,
          resourceType: p.type ?? 'Other',
          startedAt: now,
          requestHeaders: { ...(p.request.headers ?? {}), ...(this.extraReq.get(p.requestId) ?? {}) },
          postData: p.request.postData,
        };
        this.extraReq.delete(p.requestId);
        if (p.request.hasPostData && !p.request.postData) {
          debuggerManager
            .send(tabId, 'Network.getRequestPostData', { requestId: p.requestId })
            .then((r: any) => {
              entry.postData = r.postData;
              this.notify();
            })
            .catch(() => {});
        }
        this.byKey.set(entry.key, entry);
        this.entries.push(entry);
        if (this.entries.length > MAX_ENTRIES) {
          const removed = this.entries.splice(0, this.entries.length - MAX_ENTRIES);
          for (const r of removed) this.byKey.delete(r.key);
        }
        this.notify();
        break;
      }
      case 'Network.requestWillBeSentExtraInfo': {
        const e = this.byKey.get(this.keyFor(p.requestId));
        if (e && p.headers) e.requestHeaders = { ...e.requestHeaders, ...p.headers };
        else if (p.headers) this.remember(this.extraReq, p.requestId, p.headers);
        break;
      }
      case 'Network.responseReceived': {
        const e = this.byKey.get(this.keyFor(p.requestId));
        if (!e) return;
        e.status = p.response.status;
        e.statusText = p.response.statusText;
        // Raw headers from ExtraInfo (incl. Set-Cookie) win over the filtered ones.
        e.responseHeaders = { ...(p.response.headers ?? {}), ...(e.responseHeaders ?? {}), ...(this.extraRes.get(p.requestId) ?? {}) };
        this.extraRes.delete(p.requestId);
        e.mimeType = p.response.mimeType;
        e.fromCache = p.response.fromDiskCache || p.response.fromServiceWorker;
        this.notify();
        break;
      }
      case 'Network.responseReceivedExtraInfo': {
        const e = this.byKey.get(this.keyFor(p.requestId));
        if (e && e.status != null && p.headers) e.responseHeaders = { ...(e.responseHeaders ?? {}), ...p.headers };
        else if (p.headers) this.remember(this.extraRes, p.requestId, p.headers);
        break;
      }
      case 'Network.loadingFinished': {
        this.track(tabId, p.requestId, false);
        const e = this.byKey.get(this.keyFor(p.requestId));
        if (!e) return;
        e.endedAt = Date.now();
        e.encodedSize = p.encodedDataLength;
        if (BODY_TYPES.has(e.resourceType) && (p.encodedDataLength ?? 0) <= MAX_BODY * 4) {
          debuggerManager
            .send(tabId, 'Network.getResponseBody', { requestId: p.requestId })
            .then((r: any) => {
              const body: string = r.body ?? '';
              e.responseBodyBase64 = r.base64Encoded;
              if (body.length > MAX_BODY) {
                e.responseBody = body.slice(0, MAX_BODY);
                e.bodyTruncated = true;
                e.bodyNote = t(`잘림 (${body.length.toLocaleString()}자 중 ${MAX_BODY.toLocaleString()}자)`, `truncated (${MAX_BODY.toLocaleString()} of ${body.length.toLocaleString()} chars)`);
              } else e.responseBody = body;
              this.notify();
            })
            .catch(() => {
              e.bodyNote = t('본문을 가져올 수 없음', 'body unavailable');
            });
        } else if (!BODY_TYPES.has(e.resourceType)) {
          e.bodyNote = t(`${e.resourceType} 본문은 저장하지 않음`, `${e.resourceType} bodies are not stored`);
        }
        this.notify();
        break;
      }
      case 'Network.loadingFailed': {
        this.track(tabId, p.requestId, false);
        const e = this.byKey.get(this.keyFor(p.requestId));
        if (!e) return;
        e.failed = true;
        e.errorText = p.canceled ? 'canceled' : p.blockedReason ? `blocked: ${p.blockedReason}` : p.errorText;
        e.endedAt = Date.now();
        this.notify();
        break;
      }
    }
  }

  /** Newest entries of a tab whose URL (or method/status) matches `query`, for the model to inspect. */
  find(tabId: number, query: string, limit = 3): NetEntry[] {
    const q = query.trim().toLowerCase();
    const out: NetEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.entries[i];
      if (e.tabId !== tabId || ['Image', 'Font', 'Stylesheet', 'Media', 'Script'].includes(e.resourceType)) continue;
      if (!q || e.url.toLowerCase().includes(q) || e.method.toLowerCase() === q || String(e.status) === q || (q === 'error' && (e.failed || (e.status ?? 0) >= 400))) out.push(e);
    }
    return out;
  }

  /** One request with headers and body excerpts, as text for the model. Secrets are left out (the Developer tools tab shows them in full). */
  describe(e: NetEntry, maxBody = 1500, mask?: (s: string) => string): string {
    const applyMask = (s: string) => (mask ? mask(s) : s);
    const pick = (h: Record<string, string> | undefined, names: string[]) =>
      Object.entries(h ?? {})
        .filter(([k]) => names.includes(k.toLowerCase()))
        .map(([k, v]) => `${k}: ${applyMask(redactHeader(k, String(v))).slice(0, 200)}`)
        .join('\n');
    const body = (raw?: string, b64?: boolean) => {
      if (raw == null) return '';
      if (b64) return `(binary, ${raw.length} base64 chars)`;
      const b = applyMask(redactBody(raw));
      return b.length > maxBody ? b.slice(0, maxBody) + `… (${b.length} chars)` : b;
    };
    const lines = [
      `${e.method} ${applyMask(redactUrl(e.url))}`,
      `Status: ${e.failed ? `FAILED ${e.errorText ?? ''}` : `${e.status ?? 'pending'} ${e.statusText ?? ''}`.trim()}${e.actionLabel ? ` (during: ${e.actionLabel})` : ''}`,
    ];
    const reqH = pick(e.requestHeaders, ['content-type', 'authorization', 'cookie', 'referer']);
    if (reqH) lines.push('Request headers:', reqH);
    if (e.postData) lines.push('Request body:', body(e.postData));
    const resH = pick(e.responseHeaders, ['content-type', 'location', 'set-cookie', 'cache-control']);
    if (resH) lines.push('Response headers:', resH);
    if (e.responseBody != null) lines.push('Response body:', body(e.responseBody, e.responseBodyBase64) || '(empty)');
    else if (e.bodyNote) lines.push(`Response body: ${e.bodyNote}`);
    return lines.join('\n');
  }

  /** Short text summary of requests made during an action, given to the model. */
  summarizeAction(actionId: number, tabId?: number, limit = 8): string {
    const list = this.entries.filter(
      (e) => e.actionId === actionId && (tabId == null || e.tabId === tabId) && !['Image', 'Font', 'Stylesheet', 'Media', 'Script'].includes(e.resourceType) && !isNoiseRequest(e.url),
    );
    if (!list.length) return '';
    const lines = list.slice(0, limit).map((e) => `${e.method} ${shortUrl(redactUrl(e.url))} → ${e.failed ? 'FAILED ' + e.errorText : e.status ?? 'pending'}`);
    if (list.length > limit) lines.push(`(+${list.length - limit} more)`);
    return `Network requests triggered:\n${lines.join('\n')}`;
  }

  toHAR(entries = this.entries) {
    const hdrs = (h?: Record<string, string>) => Object.entries(h ?? {}).map(([name, value]) => ({ name, value: String(value) }));
    return {
      log: {
        version: '1.2',
        creator: { name: 'Palinurus', version: '0.1.0' },
        pages: [],
        entries: entries.map((e) => ({
          startedDateTime: new Date(e.startedAt).toISOString(),
          time: (e.endedAt ?? e.startedAt) - e.startedAt,
          request: {
            method: e.method,
            url: e.url,
            httpVersion: 'HTTP/1.1',
            headers: hdrs(e.requestHeaders),
            queryString: [...safeUrl(e.url).searchParams].map(([name, value]) => ({ name, value })),
            cookies: [],
            headersSize: -1,
            bodySize: e.postData?.length ?? 0,
            ...(e.postData
              ? { postData: { mimeType: e.requestHeaders['Content-Type'] ?? e.requestHeaders['content-type'] ?? '', text: e.postData } }
              : {}),
          },
          response: {
            status: e.status ?? 0,
            statusText: e.statusText ?? e.errorText ?? '',
            httpVersion: 'HTTP/1.1',
            headers: hdrs(e.responseHeaders),
            cookies: [],
            content: {
              size: e.responseBody?.length ?? 0,
              mimeType: e.mimeType ?? '',
              ...(e.responseBody != null ? { text: e.responseBody, ...(e.responseBodyBase64 ? { encoding: 'base64' } : {}) } : {}),
            },
            redirectURL: e.redirectedTo ?? '',
            headersSize: -1,
            bodySize: e.encodedSize ?? -1,
          },
          cache: {},
          timings: { send: 0, wait: (e.endedAt ?? e.startedAt) - e.startedAt, receive: 0 },
          _palinurusAction: e.actionLabel ?? null,
          _resourceType: e.resourceType,
        })),
      },
    };
  }
}

function safeUrl(u: string) {
  try {
    return new URL(u);
  } catch {
    return new URL('about:blank');
  }
}

export function shortUrl(u: string, max = 90) {
  const url = safeUrl(u);
  const s = url.origin === 'null' ? u : url.pathname + url.search;
  const full = (url.host ? url.host : '') + s;
  return full.length > max ? full.slice(0, max - 1) + '…' : full;
}

export const networkLog = new NetworkLog();

/**
 * Requests whose failure says nothing about the site under test: browser-initiated
 * favicon lookups, third-party calls (analytics, trackers) that an ad blocker or
 * DNS refused — those fail the same way on a perfectly healthy page — and
 * third-party requests cut off by a navigation (crash reporters, beacons).
 */
export function isNoiseRequest(url: string, opts: { errorText?: string; pageUrl?: string } = {}) {
  if (/\/favicon\.ico(?:[?#]|$)/i.test(url)) return true;
  if (opts.errorText && opts.pageUrl && /^(net::ERR_ABORTED|canceled)$/i.test(opts.errorText.trim())) {
    try {
      return new URL(url).host !== new URL(opts.pageUrl).host;
    } catch {
      return false;
    }
  }
  if (opts.errorText && opts.pageUrl && /ERR_NAME_NOT_RESOLVED|ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_ADMINISTRATOR/.test(opts.errorText)) {
    try {
      return new URL(url).host !== new URL(opts.pageUrl).host;
    } catch {
      return false;
    }
  }
  return false;
}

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
