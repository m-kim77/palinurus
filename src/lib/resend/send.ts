/** Sends a planned resend from the panel and reads the answer. */
import { t } from '../i18n';
import { RESEND_RULE_ID, buildResendRule, type ResendPlan } from './request';

export interface ResendResult {
  status: number;
  statusText: string;
  /** Where a redirect answer points, as a full address. It is shown, not followed. */
  redirectTo?: string;
  headers: [string, string][];
  body: string;
  /** Why the body is not (all) shown. */
  bodyNote?: string;
  bytes: number;
  ms: number;
  /** Something the user should know about how the send ended. */
  warning?: string;
}

export const RESEND_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 512 * 1024;
const TEXTUAL = /^text\/|json|xml|javascript|x-www-form-urlencoded|html|csv/i;

/** Removes the header rule of a resend. The service worker does the same when a panel closes, for a resend cut short. */
export async function clearResendRule(): Promise<void> {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RESEND_RULE_ID] });
}

async function readCapped(res: Response): Promise<{ bytes: Uint8Array; total: number; cut: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), total: 0, cut: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    chunks.push(value);
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {
        /* the connection is being dropped anyway */
      });
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(total, MAX_BODY_BYTES));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, bytes.length - at);
    bytes.set(part, at);
    at += part.length;
    if (at >= bytes.length) break;
  }
  return { bytes, total, cut: total > MAX_BODY_BYTES };
}

let queue: Promise<unknown> = Promise.resolve();

export interface SendOptions {
  /**
   * Runs at the head of the queue, right before the request goes: the place for a rate limit's
   * turn, so time spent behind earlier sends is not counted as spacing. Throwing sends nothing.
   */
  beforeSend?: () => Promise<void>;
}

/**
 * Sends the plan. One at a time: the header rule is keyed to an address, so two resends at once
 * could dress each other's request. No cookies of the browser are sent and none are stored:
 * the request carries exactly what the editor shows.
 */
export function sendResend(plan: ResendPlan, signal: AbortSignal, opts: SendOptions = {}): Promise<ResendResult> {
  const next = queue.then(async () => {
    await opts.beforeSend?.();
    return sendOne(plan, signal);
  });
  queue = next.catch(() => undefined);
  return next;
}

async function sendOne(plan: ResendPlan, signal: AbortSignal): Promise<ResendResult> {
  const rule = buildResendRule(plan, chrome.runtime.id);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [RESEND_RULE_ID], addRules: rule ? [rule as unknown as chrome.declarativeNetRequest.Rule] : [] });
  const sent = await request(plan, signal).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  // The rule must not outlive its request, whatever happened to it; and a failure to remove it must not hide the answer.
  const ruleLeft = await clearResendRule().then(
    () => false,
    () => true,
  );
  if ('error' in sent) throw sent.error;
  if (!ruleLeft) return sent.result;
  return { ...sent.result, warning: t('이번 요청에 쓴 헤더 규칙을 지우지 못했습니다. 패널을 닫으면 지워집니다.', 'The header rule of this request could not be removed. Closing the panel removes it.') };
}

interface RedirectSeen {
  status: number;
  statusText: string;
  headers: [string, string][];
}

/**
 * Watches for the redirect answer to this one request. fetch hides such an answer when told not to
 * follow it (no status, no Location), so it is read from the browser's request events instead.
 */
function watchRedirect(url: string): { seen: () => RedirectSeen | undefined; stop: () => void } {
  let found: RedirectSeen | undefined;
  const own = `chrome-extension://${chrome.runtime.id}`;
  const listener = (d: chrome.webRequest.OnHeadersReceivedDetails): undefined => {
    if (d.url !== url || d.initiator !== own || d.statusCode < 300 || d.statusCode >= 400) return undefined;
    found = {
      status: d.statusCode,
      statusText: d.statusLine.replace(/^HTTP\/[\d.]+\s+\d+\s*/, ''),
      headers: (d.responseHeaders ?? []).map((h): [string, string] => [h.name.toLowerCase(), h.value ?? '']),
    };
    return undefined;
  };
  chrome.webRequest.onHeadersReceived.addListener(listener, { urls: ['http://*/*', 'https://*/*'], types: ['xmlhttprequest'] }, ['responseHeaders']);
  return { seen: () => found, stop: () => chrome.webRequest.onHeadersReceived.removeListener(listener) };
}

function redirectResult(plan: ResendPlan, seen: RedirectSeen | undefined, ms: number): ResendResult {
  const location = seen?.headers.find(([name]) => name === 'location')?.[1];
  let redirectTo: string | undefined;
  try {
    redirectTo = location ? new URL(location, plan.url).href : undefined;
  } catch {
    redirectTo = undefined;
  }
  return {
    status: seen?.status ?? 0,
    statusText: seen?.statusText ?? '',
    redirectTo,
    headers: seen?.headers ?? [],
    body: '',
    bodyNote: t('리디렉션 응답입니다. 적어 둔 헤더가 다른 주소로 가지 않도록 따라가지 않았습니다.', 'This is a redirect. It was not followed, so the headers written here go nowhere else.'),
    bytes: 0,
    ms,
  };
}

async function request(plan: ResendPlan, signal: AbortSignal): Promise<ResendResult> {
  const timeout = AbortSignal.timeout(RESEND_TIMEOUT_MS);
  const redirect = watchRedirect(plan.url);
  const t0 = performance.now();
  try {
    const res = await fetch(plan.url, {
      method: plan.method,
      headers: plan.fetchHeaders,
      // A Blob without a type: no Content-Type unless the editor has one.
      body: plan.body == null ? undefined : new Blob([plan.body]),
      credentials: 'omit',
      cache: 'no-store',
      // Following would carry the editor's headers (an API key, say) to wherever the server points.
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, timeout]),
    });
    if (res.type === 'opaqueredirect') return redirectResult(plan, redirect.seen(), Math.round(performance.now() - t0));
    const { bytes, total, cut } = await readCapped(res);
    const type = res.headers.get('content-type') ?? '';
    const textual = !type || TEXTUAL.test(type);
    return {
      status: res.status,
      statusText: res.statusText,
      headers: [...res.headers.entries()],
      body: textual ? new TextDecoder().decode(bytes) : '',
      bodyNote: bodyNote(type, textual, cut),
      bytes: total,
      ms: Math.round(performance.now() - t0),
    };
  } catch (e) {
    if (timeout.aborted && !signal.aborted) throw new Error(t(`${RESEND_TIMEOUT_MS / 1000}초 안에 응답이 없었습니다.`, `No answer within ${RESEND_TIMEOUT_MS / 1000} seconds.`));
    throw e;
  } finally {
    redirect.stop();
  }
}

function bodyNote(type: string, textual: boolean, cut: boolean): string | undefined {
  if (!textual) return t(`글자가 아닌 본문(${type})이라 보여 주지 않습니다.`, `The body is not text (${type}), so it is not shown.`);
  if (cut) return t(`본문이 커서 앞 ${Math.round(MAX_BODY_BYTES / 1024)}KB만 보여 줍니다.`, `The body is large: only the first ${Math.round(MAX_BODY_BYTES / 1024)} KB are shown.`);
  return undefined;
}
