import { debuggerManager } from './debugger';
import { t } from '../i18n';
import { maskedUrl } from '../mask/shown';
import { FrameStore } from '../recon/frames';

interface LocationHint {
  url?: string;
  lineNumber?: number;
}

/** Use only the passive event. Omit query strings, fragments, paths and inline code. */
function initiatorLabels(info?: LocationHint & { type?: string; stack?: { callFrames?: LocationHint[] } }): string[] | undefined {
  if (!info) return;
  const labels: string[] = [];
  for (const frame of [info, ...(info.stack?.callFrames ?? []).slice(0, 8)]) {
    if (!frame.url) continue;
    let location: URL;
    try { location = new URL(frame.url); } catch { continue; }
    if (!['http:', 'https:'].includes(location.protocol)) continue;
    const file = location.pathname.split('/').pop() || 'document';
    if (!/^[a-zA-Z0-9_.@-]{1,96}$/.test(file)) continue;
    const line = frame.lineNumber;
    const label = line != null && Number.isSafeInteger(line) && line >= 0 ? file + ':' + (line + 1) : file;
    if (labels.at(-1) !== label) labels.push(label);
  }
  if (labels.length) return labels;
  if (info.type && ['script', 'parser', 'preload', 'preflight'].includes(info.type)) return [info.type];
}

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
  /** Short locations already reported with the request. No source bodies or full URLs. */
  initiator?: string[];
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
  /** resend_request: the address of the request it was resent from; its headers were sent again, so it decides raw-ness too. */
  resentFromUrl?: string;
  /** resend_request: the model's note, to tell attempts apart. */
  resendNote?: string;
  /** resend_request: sent as this saved identity, or "anonymous"; its values are never shown to the model. */
  asIdentity?: string;
  /** resend_request: which capture of the identity was worn (name, site, time), never its values; a later resend resolves it afresh. */
  identityRef?: { name: string; site: string; capturedAt: number };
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
/** The slot of an action that names no tab: it claims requests of any tab no tab-bound action claims. */
const ANY_TAB = 'any';

type Listener = () => void;

export class NetworkLog {
  entries: NetEntry[] = [];
  actions: ActionMark[] = [];
  recording = true;
  /** WebSocket and server-sent event frames, per connection (list_sockets, get_frames, the Network view). */
  readonly frames = new FrameStore();
  private byKey = new Map<string, NetEntry>();
  private redirects = new Map<string, number>();
  /** The action each tab runs now (or ran in the last ACTION_TAIL_MS): calls in different workspaces overlap, so one slot would hand one call's requests to another. */
  private current = new Map<number | typeof ANY_TAB, { mark: ActionMark; until: number }>();
  private listeners = new Set<Listener>();
  private notifyScheduled = false;
  private inflight = new Map<number, Map<string, number>>();
  private nextActionId = 1;
  /** *ExtraInfo events may arrive before the main event; buffer them. */
  private extraReq = new Map<string, Record<string, string>>();
  private extraRes = new Map<string, Record<string, string>>();

  constructor() {
    debuggerManager.onEvent((tabId, method, params) => this.handle(tabId, method, params));
    debuggerManager.onDetach((tabId) => {
      this.inflight.delete(tabId);
      // The action stays: the debugger may reconnect mid-action, and ACTION_TAIL_MS after its end clears it.
    });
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
    this.current.set(tabId ?? ANY_TAB, { mark, until: Infinity });
    this.notify();
    return mark.id;
  }

  endAction(id: number) {
    for (const cur of this.current.values()) if (cur.mark.id === id) cur.until = Date.now() + ACTION_TAIL_MS;
  }

  /** The action a request of `tabId` made at `now` belongs to: the tab's own, else a tab-less one. */
  private actionOn(tabId: number, now: number): ActionMark | undefined {
    const cur = this.current.get(tabId) ?? this.current.get(ANY_TAB);
    return cur && now <= cur.until ? cur.mark : undefined;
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
    this.frames.clear();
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

  /** WebSocket and EventSource events; true when the event was one of them. */
  private handleSocket(tabId: number, method: string, p: any): boolean {
    switch (method) {
      case 'Network.webSocketCreated': {
        if (!this.recording) return true;
        this.frames.open(tabId, p.requestId, p.url, 'websocket');
        this.record({ key: p.requestId, requestId: p.requestId, tabId, method: 'GET', url: p.url, resourceType: 'WebSocket', startedAt: Date.now(), requestHeaders: {} });
        return true;
      }
      case 'Network.webSocketWillSendHandshakeRequest': {
        const e = this.byKey.get(p.requestId);
        if (e && p.request?.headers) e.requestHeaders = { ...p.request.headers };
        return true;
      }
      case 'Network.webSocketHandshakeResponseReceived': {
        this.frames.handshake(p.requestId, p.response?.status);
        const e = this.byKey.get(p.requestId);
        if (e) {
          e.status = p.response?.status;
          e.statusText = p.response?.statusText;
          e.responseHeaders = p.response?.headers;
          this.notify();
        }
        return true;
      }
      case 'Network.webSocketFrameSent':
      case 'Network.webSocketFrameReceived':
        this.frames.frame(p.requestId, method === 'Network.webSocketFrameSent' ? 'sent' : 'received', p.response?.opcode ?? 1, p.response?.payloadData ?? '');
        this.notify();
        return true;
      case 'Network.webSocketFrameError':
        this.frames.error(p.requestId, p.errorMessage ?? 'frame error');
        return true;
      case 'Network.webSocketClosed': {
        this.frames.close(p.requestId);
        const e = this.byKey.get(p.requestId);
        if (e) e.endedAt = Date.now();
        this.notify();
        return true;
      }
      case 'Network.eventSourceMessageReceived':
        this.frames.frame(p.requestId, 'received', 1, p.data ?? '', p.eventName || undefined);
        this.notify();
        return true;
      default:
        return false;
    }
  }

  private handle(tabId: number, method: string, p: any) {
    if (this.handleSocket(tabId, method, p)) return;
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
        const act = this.actionOn(tabId, now);
        const entry: NetEntry = {
          key: this.keyFor(p.requestId),
          requestId: p.requestId,
          tabId,
          actionId: act?.id,
          actionLabel: act?.label,
          method: p.request.method,
          url: p.request.url,
          resourceType: p.type ?? 'Other',
          initiator: initiatorLabels(p.initiator),
          startedAt: now,
          requestHeaders: { ...(p.request.headers ?? {}), ...(this.extraReq.get(p.requestId) ?? {}) },
          postData: p.request.postData,
        };
        this.extraReq.delete(p.requestId);
        if (entry.resourceType === 'EventSource') this.frames.open(tabId, p.requestId, entry.url, 'sse');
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
        this.frames.close(p.requestId);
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
        if (this.frames.has(p.requestId)) this.frames.error(p.requestId, p.errorText ?? 'failed');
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

  /** Short text summary of requests made during an action, given to the model. */
  summarizeAction(actionId: number, tabId?: number, limit = 8): string {
    const list = this.entries.filter(
      (e) => e.actionId === actionId && (tabId == null || e.tabId === tabId) && !['Image', 'Font', 'Stylesheet', 'Media', 'Script'].includes(e.resourceType) && !isNoiseRequest(e.url),
    );
    if (!list.length) return '';
    const lines = list.slice(0, limit).map((e) => `${e.method} ${shortUrl(maskedUrl(e.url))} → ${e.failed ? 'FAILED ' + e.errorText : e.status ?? 'pending'}`);
    if (list.length > limit) lines.push(`(+${list.length - limit} more)`);
    return `Network requests triggered:\n${lines.join('\n')}`;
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

