/**
 * resend_request: a recorded request sent again with changes, the way the user's own resend in the
 * Developer tools tab sends it (src/lib/resend/): from the side panel with credentials: 'omit', the
 * recorded headers as they were (Cookie, User-Agent, Referer, Origin through a one-request header
 * rule), redirects not followed. Same site and site limit only, approval like a risky click for
 * anything that can change data, and the shared rate limit.
 */
import { networkLog, type NetEntry } from '../browser/network';
import { cut, headerEchoes, joinMasked, maskedPolicy, plain, policyFor, shown, type MaskPolicy, type Masked, type ShownExtra, type ShownKind } from '../mask';
import { maskContextOf } from '../mask/context';
import { applyChanges, describeChanges, readResendChanges, type RequestShape } from '../recon/changes';
import { compareResponses, comparisonText } from '../recon/compare';
import { bodyFieldNames } from '../recon/endpoints';
import { clampCap, clampPerSecond, capReason, resendLimiter } from '../recon/limiter';
import { resendTargetRefusal } from '../recon/target';
import { ANONYMOUS, identityRef, resolveAs, resolveRef, substituteIdentity, type AsTarget, type IdentityRef } from '../recon/identity';
import { listIdentities } from '../recon/identity-store';
import { CREDENTIAL_HEADER, headerLines, planResend, type ResendPlan } from '../resend/request';
import { sendResend, type ResendResult } from '../resend/send';
import { answerOf } from './action';
import { stoppedWhileAsking } from './stopped';
import { originOfUrl } from './allow';
import { isRiskyLabel, isRiskyUrl } from './risky';
import { isSecretName } from '../browser/redact';
import { identityRefusal } from './saved-info-lock';
import type { ToolContext, ToolOutput } from './tools';

export const RESEND_BODY_DEFAULT = 4_000;
export const RESEND_BODY_MAX = 40_000;
const RESEND_BODY_MIN = 200;
const NOTE_MAX = 300;
/** Shorter values are not scrubbed from results: they would match ordinary text. */
const MIN_SCRUB_LENGTH = 4;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Words auto-allow reads the kind of action from (see autoallow/rules categoryOf). */
const METHOD_WORDS: Record<string, string> = { POST: 'send', PUT: 'send', PATCH: 'send', DELETE: 'delete' };
/** A GET can still change data through these. */
const METHOD_OVERRIDE_HEADER = /^x-(?:http-)?method(?:-override)?$/i;
const METHOD_OVERRIDE_PARAM = /^_?method$/i;
/** How much of the address and body the approval question shows. */
const QUESTION_URL_CHARS = 160;
const QUESTION_BODY_CHARS = 300;
/** The count of callers that have no conversation object of their own. */
const SHARED_KEY = {};

let resendSeq = 0;

function findEntry(id: string, tabId: number): NetEntry | undefined {
  return networkLog.entries.find((e) => e.key === id && e.tabId === tabId);
}

function shapeOf(e: NetEntry): RequestShape {
  const headers = Object.fromEntries(Object.entries(e.requestHeaders).filter(([name]) => !name.startsWith(':')));
  return { method: e.method.toUpperCase(), url: e.url, headers, ...(e.postData != null ? { body: e.postData } : {}) };
}

/** The values a masked view hides: whole header values and, for cookies and schemes, their parts. */
export const hiddenValues = headerEchoes;

function toBase64(v: string): string {
  try {
    return btoa(String.fromCharCode(...new TextEncoder().encode(v)));
  } catch {
    return v;
  }
}

/** A value and the forms a server may echo it in: URL-encoded, JSON-escaped, base64. */
function secretForms(values: readonly string[]): string[] {
  const forms = values.flatMap((v) => [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1), toBase64(v)]);
  return [...new Set(forms)].filter((v) => v.length >= MIN_SCRUB_LENGTH).sort((a, b) => b.length - a.length);
}

export function scrubber(values: readonly string[]): (s: string) => string {
  return (s) => values.reduce((acc, v) => acc.split(v).join('(hidden)'), s);
}

function addressLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}${u.search ? '?…' : ''}`;
  } catch {
    return url.slice(0, 80);
  }
}

function hasMethodOverride(req: RequestShape): boolean {
  if (Object.keys(req.headers).some((h) => METHOD_OVERRIDE_HEADER.test(h))) return true;
  try {
    return [...new URL(req.url).searchParams.keys()].some((k) => METHOD_OVERRIDE_PARAM.test(k));
  } catch {
    return false;
  }
}

function needsApproval(req: RequestShape): boolean {
  if (!SAFE_METHODS.has(req.method) || hasMethodOverride(req)) return true;
  // GET and HEAD go without a body; an OPTIONS body is asked about.
  if (req.method === 'OPTIONS' && req.body) return true;
  return isRiskyUrl(req.url) || (!!req.body && isRiskyLabel(req.body));
}

/** The address and body as the question shows them: secrets masked, then cut to a readable length. */
function questionDetail(p: Prepared, policy: MaskPolicy, extra: ShownExtra): string {
  const shownUrl = cut(shown('url', p.plan.url, policy, extra), QUESTION_URL_CHARS, () => '…');
  const shownBody = p.plan.body ? cut(shown('body', p.plan.body, policy, extra), QUESTION_BODY_CHARS, () => '…') : '';
  return `${shownUrl}${shownBody ? ` · body: ${shownBody}` : ''}`;
}

function headerRecord(pairs: readonly [string, string][]): Record<string, string> {
  return pairs.reduce<Record<string, string>>((acc, [k, v]) => ({ ...acc, [k]: acc[k] != null ? `${acc[k]}\n${v}` : v }), {});
}

const bodyCutNote = (n: number, max: number) => `… (${n} chars, cut at ${max}; ask again with a larger max_body_chars)`;

function sentHeaders(plan: ResendPlan): Record<string, string> {
  return Object.fromEntries([...plan.fetchHeaders, ...plan.ruleHeaders.map((h): [string, string] => [h.name, h.value])]);
}

/** What a record keeps of the headers sent: an identity's credentials never, only the reference to it. */
function recordedHeaders(plan: ResendPlan, as?: string): Record<string, string> {
  const sent = sentHeaders(plan);
  return as ? Object.fromEntries(Object.entries(sent).filter(([k]) => !CREDENTIAL_HEADER.test(k))) : sent;
}

interface Worn {
  as?: string;
  ref?: IdentityRef;
  identitySecrets: string[];
}

/** Echoes of a worn identity's values (a server reflecting the cookie, say) are blanked before the record is kept. */
function identityScrub(plan: ResendPlan, worn: Worn): (s: string) => string {
  if (!worn.as) return (s) => s;
  const credentials = Object.fromEntries(Object.entries(sentHeaders(plan)).filter(([k]) => CREDENTIAL_HEADER.test(k)));
  const values = [...hiddenValues(credentials), ...worn.identitySecrets];
  return values.length ? scrubber([...new Set(values)].sort((a, b) => b.length - a.length)) : (s) => s;
}

function recordResend(from: NetEntry, plan: ResendPlan, startedAt: number, outcome: { result?: ResendResult; error?: string }, note: string | undefined, worn: Worn): NetEntry {
  const r = outcome.result;
  const hide = identityScrub(plan, worn);
  const entry: NetEntry = {
    key: `r${++resendSeq}`,
    requestId: `resend-${resendSeq}`,
    tabId: from.tabId,
    method: plan.method,
    url: plan.url,
    resourceType: 'Fetch',
    startedAt,
    endedAt: startedAt + (r?.ms ?? 0),
    requestHeaders: recordedHeaders(plan, worn.as),
    ...(plan.body != null ? { postData: plan.body } : {}),
    resentFrom: from.key,
    resentFromUrl: from.url,
    ...(note ? { resendNote: note } : {}),
    ...(worn.as ? { asIdentity: worn.as } : {}),
    ...(worn.ref ? { identityRef: worn.ref } : {}),
    ...(r
      ? {
          status: r.status,
          statusText: hide(r.statusText),
          responseHeaders: headerRecord(r.headers.map(([k, v]): [string, string] => [k, hide(v)])),
          mimeType: r.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1].split(';')[0],
          responseBody: hide(r.body),
          encodedSize: r.bytes,
          ...(r.redirectTo ? { redirectedTo: hide(r.redirectTo) } : {}),
          ...(r.bodyNote ? { bodyNote: r.bodyNote } : {}),
        }
      : { failed: true, errorText: outcome.error == null ? undefined : hide(outcome.error) }),
  };
  networkLog.record(entry);
  return entry;
}

interface Prepared {
  entry: NetEntry;
  request: RequestShape;
  plan: ResendPlan;
  changes: string[];
  /** Sent as this identity name or "anonymous" (asked for now, or carried from a resend made as one). */
  as?: string;
  /** The capture of the identity worn, kept with the record instead of its values. */
  ref?: IdentityRef;
  /** Values of the identity used, kept out of every result. */
  identitySecrets: string[];
  /** Credential-named query parameters and body fields of the recorded account that `as` left in place. */
  left: string[];
  /** Why the identity's Authorization was not sent, when it was not. */
  withheld?: string;
}

const asWords = (as?: string) => (!as ? '' : as === ANONYMOUS ? ' as anonymous (no login)' : ` as identity "${as}"`);

interface Wearing {
  request: RequestShape;
  name?: string;
  ref?: IdentityRef;
  secrets: string[];
  removed: string[];
  left: string[];
  withheld?: string;
  carried?: string;
}

function wear(request: RequestShape, target: AsTarget): Wearing | ToolOutput {
  const worn = substituteIdentity(request, target);
  if (!worn.ok) return { text: worn.error, error: true };
  const named = target === ANONYMOUS ? { name: ANONYMOUS } : { name: target.name, ref: identityRef(target) };
  return { request: worn.request, ...named, secrets: secretForms(worn.secrets), removed: worn.removed, left: worn.left, ...(worn.withheld ? { withheld: worn.withheld } : {}) };
}

/** The request wearing the identity `as` names, or why not. */
async function wearIdentity(request: RequestShape, as: string): Promise<Wearing | ToolOutput> {
  const target = resolveAs(as, await listIdentities());
  if (typeof target === 'object' && 'error' in target) return { text: `Not sent: ${target.error}`, error: true };
  return wear(request, target);
}

/**
 * A record made as an identity, resent without `as`: the identity is looked up again, never taken
 * from the record, and refused when it is gone or was captured again since.
 */
async function wearCarried(request: RequestShape, entry: NetEntry): Promise<Wearing | ToolOutput> {
  if (!entry.asIdentity) return { request, secrets: [], removed: [], left: [] };
  const carried = `carried from [${entry.key}]`;
  if (entry.asIdentity === ANONYMOUS) {
    const worn = wear(request, ANONYMOUS);
    return 'text' in worn ? worn : { ...worn, carried };
  }
  if (!entry.identityRef) return { text: `Not sent: [${entry.key}] was sent as identity "${entry.asIdentity}" and does not say which capture of it. Pass as with an identity name, or "anonymous".`, error: true };
  const found = resolveRef(entry.identityRef, await listIdentities(), entry.key);
  if ('error' in found) return { text: found.error, error: true };
  const worn = wear(request, found);
  return 'text' in worn ? worn : { ...worn, carried };
}

const LEFT_SCOPE = 'only credential-named query parameters and top-level body fields are checked';

/** The credentials `as` left in the URL and body, by name, as one line; empty when none. */
export function leftWords(left: readonly string[]): string[] {
  return left.length ? [`${left.map((n) => `still carries the recorded account's ${n}`).join(', ')} (${LEFT_SCOPE})`] : [];
}

async function prepare(args: Record<string, unknown>, ctx: ToolContext): Promise<Prepared | ToolOutput> {
  const id = String(args.id ?? '').replace(/^\[|\]$/g, '').trim();
  const entry = id ? findEntry(id, ctx.browser.tabId) : undefined;
  if (!entry) return { text: `No request with the id "${id}" in this tab. Use an id in brackets from list_requests.`, error: true };
  const read = readResendChanges(args);
  if (!read.ok) return { text: `Not sent: ${read.error}`, error: true };
  const applied = applyChanges(shapeOf(entry), read.changes);
  if (!applied.ok) return { text: `Not sent: ${applied.error}`, error: true };
  const refused = resendTargetRefusal(entry.url, applied.request.url, ctx.sites);
  if (refused) return { text: refused, error: true };
  const as = typeof args.as === 'string' && args.as.trim() ? args.as.trim() : undefined;
  const locked = identityRefusal(ctx, as ?? entry.asIdentity);
  if (locked) return { text: locked, error: true };
  const worn = as ? await wearIdentity(applied.request, as) : await wearCarried(applied.request, entry);
  if ('text' in worn) return worn;
  const request = worn.request;
  const planned = planResend({ method: request.method, url: request.url, headers: headerLines(Object.entries(request.headers).map(([name, value]) => ({ name, value }))), body: request.body ?? '' });
  if (!planned.ok) return { text: `Not sent: ${planned.error}`, error: true };
  const dropped = worn.removed.length ? [`removed the recorded account's ${worn.removed.join(', ')}`] : [];
  const wearing = worn.name ? [`sent${asWords(worn.name)}${worn.carried ? ` (${worn.carried}, looked up again)` : ''}`] : [];
  const changes = [...describeChanges(read.changes), ...wearing, ...dropped, ...leftWords(worn.left), ...(worn.withheld ? [worn.withheld] : [])];
  return { entry, request, plan: planned.plan, changes, ...(worn.name ? { as: worn.name } : {}), ...(worn.ref ? { ref: worn.ref } : {}), identitySecrets: worn.secrets, left: worn.left, ...(worn.withheld ? { withheld: worn.withheld } : {}) };
}

/** Asks like a risky click; returns the line for the result, or the declined result. */
async function approve(p: Prepared, ctx: ToolContext): Promise<{ note: string } | ToolOutput> {
  if (!needsApproval(p.request)) return { note: '' };
  const confirm = ctx.confirmResend ?? ctx.confirm;
  // Nobody to ask: a request that can change data is not sent unasked.
  if (!confirm) return { text: `Not sent: resending ${p.plan.method} ${addressLabel(p.plan.url)} needs the user's approval, and nobody can be asked in this run. GET, HEAD and OPTIONS resends still work.`, error: true };
  const tab = await ctx.browser.tab().catch(() => undefined);
  const policy = maskedPolicy(maskContextOf(ctx));
  const extra = { secrets: resendSecrets(p) };
  const what = `${shown('text', `Resend ${p.plan.method} ${addressLabel(p.plan.url)}${asWords(p.as)} — ${p.changes.join('; ')}`, policy, extra)} — ${questionDetail(p, policy, extra)}`;
  const context = `${METHOD_WORDS[p.plan.method] ?? ''} ${addressLabel(p.plan.url)}`.trim();
  const sensitive = bodyFieldNames(p.request.body).some((k) => isSecretName(k));
  const answer = answerOf(await confirm(what, 'request', originOfUrl(tab?.url), { url: tab?.url, tabId: ctx.browser.tabId, tabTitle: tab?.title, context, sensitive }));
  if (answer.ok) return { note: answer.note };
  // An approval card answers Stop with no: that is the user's stop, not a decline.
  if (ctx.signal?.aborted) return { text: stoppedWhileAsking(`resending ${p.plan.method} ${addressLabel(p.plan.url)}`), error: true, aborted: true };
  return {
    text: `The user declined resending ${p.plan.method} ${addressLabel(p.plan.url)}. Nothing was sent.${answer.note ? ` ${answer.note}` : ''} Do not retry it or look for another way to do it; tell the user.`,
    declined: true,
    error: true,
  };
}

/** Values the request carried (credential headers sent, the identity worn): hidden wherever they come back. */
function resendSecrets(p: Prepared): string[] {
  return [...headerEchoes({ ...p.entry.requestHeaders, ...sentHeaders(p.plan) }), ...p.identitySecrets];
}

/**
 * Raw only when the address sent to, the recorded request's own address and the one that was resent
 * from are all raw; never for anything worn as an identity, now or by the recorded request.
 */
function resendPolicy(p: Prepared, ctx: ToolContext): MaskPolicy {
  const asIdentity = !!p.as || !!p.entry.asIdentity || !!p.entry.identityRef;
  return policyFor(p.plan.url, maskContextOf(ctx), { asIdentity, alsoFrom: [p.entry.url, p.entry.resentFromUrl] });
}

interface Shown {
  headers: Record<string, Masked>;
  body: Masked;
}

function shownResponse(e: Pick<NetEntry, 'responseHeaders' | 'responseBody' | 'responseBodyBase64' | 'bodyTruncated'>, show: Show): Shown {
  const headers = Object.fromEntries(Object.entries(e.responseHeaders ?? {}).map(([k, v]) => [k, show('header', String(v), k)]));
  const body = e.responseBody == null || e.responseBodyBase64 ? plain('') : show('body', e.responseBody, undefined, e.bodyTruncated);
  return { headers, body };
}

type Show = (kind: ShownKind, text: string, name?: string, truncated?: boolean) => Masked;

function resultText(p: Prepared, rec: NetEntry, result: ResendResult, opts: { show: Show; raw: boolean; max: number; approval: string; waitedMs: number }): Masked {
  const { show } = opts;
  const now = shownResponse(rec, show);
  const before = shownResponse(p.entry, show);
  const comparison = compareResponses({ status: p.entry.status, headers: before.headers, body: p.entry.responseBody == null ? undefined : before.body }, { status: result.status, headers: now.headers, body: now.body });
  const body = cut(now.body, opts.max, bodyCutNote);
  const lines = [
    plain(`Resent as [${rec.key}] (from [${p.entry.key}])${asWords(p.as)}: ${rec.method} `) + show('url', rec.url) + plain(` → ${result.status} `) + show('text', result.statusText) + plain(` in ${result.ms} ms.`),
    plain(`Sent by Palinurus (not the page) with the recorded headers and cookies; sent header names: ${Object.keys(sentHeaders(p.plan)).join(', ') || '(none)'}. Redirects are not followed.${opts.raw ? '' : ' Cookies, tokens and passwords are hidden.'}`),
    plain('Changes: ') + show('text', p.changes.join('; ')),
    ...(p.plan.notes.length ? [plain('Notes: ') + show('text', p.plan.notes.join(' '))] : []),
    ...(opts.approval ? [show('text', opts.approval)] : []),
    ...(opts.waitedMs > 0 ? [plain(`Waited ${opts.waitedMs} ms for the rate limit.`)] : []),
    ...(result.redirectTo ? [plain('Redirect (not followed) to ') + show('url', result.redirectTo)] : []),
    ...(result.warning ? [plain('Warning: ') + show('text', result.warning)] : []),
    '',
    plain('--- Response headers ---'),
    Object.entries(now.headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
    '',
    plain(`--- Body ---`),
    result.bodyNote ? `${show('text', result.bodyNote)}\n${body}` : body || '(empty)',
    '',
    plain(`--- Compared with the original [${p.entry.key}] ---`),
    comparisonText(comparison),
  ];
  return joinMasked(lines as Masked[], '\n');
}

function maxBody(v: unknown): number {
  const n = Math.floor(Number(v) || RESEND_BODY_DEFAULT);
  return Math.min(RESEND_BODY_MAX, Math.max(RESEND_BODY_MIN, n));
}

export interface ResendDone {
  prepared: Prepared;
  rec: NetEntry;
  result: ResendResult;
  policy: MaskPolicy;
  /** Values the request carried, hidden wherever they come back. */
  secrets: string[];
  approval: string;
  waitedMs: number;
}

/** The identity worn was deleted or captured again while the user was being asked: its old values are not sent. */
async function identityChangedSince(p: Prepared): Promise<ToolOutput | undefined> {
  if (!p.ref) return undefined;
  const ref = p.ref;
  const now = (await listIdentities()).find((i) => i.name.toLowerCase() === ref.name.toLowerCase() && i.site === ref.site);
  if (now && now.capturedAt === ref.capturedAt) return undefined;
  return { text: `Not sent: identity "${ref.name}" was ${now ? 'captured again' : 'deleted'} while the user was being asked, so the approved request would carry another login. Nothing was sent; ask again with as: "${ref.name}" if it should go as the identity now saved.`, error: true };
}

/** The rate limit refused the turn (cap reached, or the call stopped while it waited): nothing was sent. */
class NoTurn extends Error {}

/** Whose count the cap is kept under: the chat or MCP session, else the snapshot memo of a run, else one shared count. */
const capKey = (ctx: ToolContext): object => ctx.conversation ?? ctx.memo ?? SHARED_KEY;

/**
 * One resend through the whole path: target check, identity, approval, rate limit, send, record.
 * A refusal, a decline or a failed send comes back as the ToolOutput to return.
 */
export async function resendOnce(args: Record<string, unknown>, ctx: ToolContext): Promise<ResendDone | ToolOutput> {
  const prepared = await prepare(args, ctx);
  if ('text' in prepared) return prepared;
  const limits = { perSecond: clampPerSecond(ctx.resendLimits?.perSecond), cap: clampCap(ctx.resendLimits?.cap) };
  const key = capKey(ctx);
  // Refused before the user is asked: a yes would only lead to a refusal.
  if (resendLimiter.remaining(key, limits.cap) <= 0) return { text: capReason(limits.cap), error: true };
  const approval = await approve(prepared, ctx);
  if ('text' in approval) return approval;
  const changed = await identityChangedSince(prepared);
  if (changed) return changed;

  // Never unmasked when an identity is worn: the model must not see that account's values.
  const policy = resendPolicy(prepared, ctx);
  const secrets = resendSecrets(prepared);
  const note = typeof args.note === 'string' ? args.note.slice(0, NOTE_MAX) : undefined;
  const signal = ctx.signal ?? new AbortController().signal;
  let waitedMs = 0;
  let startedAt = Date.now();
  // The turn is taken at the head of the send queue: a wait behind earlier sends is not spacing.
  const beforeSend = async () => {
    const turn = await resendLimiter.acquire(key, limits, ctx.signal);
    if (!turn.ok) throw new NoTurn(turn.reason);
    waitedMs = turn.waitedMs;
    startedAt = Date.now();
  };
  try {
    const result = await sendResend(prepared.plan, signal, { beforeSend });
    const rec = recordResend(prepared.entry, prepared.plan, startedAt, { result }, note, prepared);
    return { prepared, rec, result, policy, secrets, approval: approval.note, waitedMs };
  } catch (e) {
    // Stopped while it waited for its turn: the user's stop, as during the approval.
    if (e instanceof NoTurn) return { text: e.message, error: true, ...(ctx.signal?.aborted ? { aborted: true } : {}) };
    const message = e instanceof Error ? e.message : String(e);
    const rec = recordResend(prepared.entry, prepared.plan, startedAt, { error: message }, note, prepared);
    return { text: shown('text', `The resend [${rec.key}] failed: ${message} It may or may not have reached the server.`, maskedPolicy(maskContextOf(ctx)), { secrets }), error: true };
  }
}

export async function resendRequestTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const done = await resendOnce(args, ctx);
  if ('text' in done) return done;
  const { prepared, rec, result } = done;
  // Every piece goes through shown, not just the body: a redirect, a status text or a note can echo a value too.
  return { text: resultText(prepared, rec, result, { show: doneShow(done), raw: done.policy.raw, max: maxBody(args.max_body_chars), approval: done.approval, waitedMs: done.waitedMs }) };
}

/** shown() under a finished resend's policy, with the values it carried hidden. */
export function doneShow(done: Pick<ResendDone, 'policy' | 'secrets'>): Show {
  return (kind, text, name, truncated) => shown(kind, text, done.policy, { secrets: done.secrets, name, truncated });
}
