/**
 * compare_access: each recorded GET/HEAD resent as another identity (or anonymous) through
 * resend_request's own path (target check, approval, rate limit, recording), and a table of how
 * each answer compares with the original. Anything else is listed as skipped.
 */
import { networkLog, type NetEntry } from '../browser/network';
import { maskedPolicy, shown } from '../mask';
import { maskContextOf } from '../mask/context';
import type { ResendResult } from '../resend/send';
import { compareResponses } from '../recon/compare';
import { accessText, ANONYMOUS, classifyAccess, resolveAs, type AccessRow } from '../recon/identity';
import { listIdentities } from '../recon/identity-store';
import { doneShow, leftWords, resendOnce } from './resend-tool';
import { identityRefusal } from './saved-info-lock';
import type { ToolContext, ToolOutput } from './tools';

export const COMPARE_ACCESS = { maxIds: 20, keyDiffRows: 3, bodyDefault: 40_000, bodyMin: 200, bodyMax: 40_000 } as const;
const SENDABLE = new Set(['GET', 'HEAD']);

function ids(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : [];
  return [...new Set(list.map((x) => String(x).trim().replace(/^\[|\]$/g, '')).filter(Boolean))];
}

function keyDiffWords(beforeBody: string, afterBody: string): string | undefined {
  const json = compareResponses({ headers: {}, body: beforeBody }, { headers: {}, body: afterBody }).json;
  if (!json) return undefined;
  const parts = [json.added.length ? `added ${json.added.join(', ')}` : '', json.removed.length ? `removed ${json.removed.join(', ')}` : '', json.changed.length ? `changed ${json.changed.join(', ')}` : ''].filter(Boolean);
  return parts.length ? parts.join('; ') : undefined;
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** The bodies as compared: whole, or the part both have when either one was cut, with a note saying so. */
function comparable(entry: NetEntry, result: ResendResult): { before: string; after: string; note?: string } {
  const before = entry.responseBody ?? '';
  const after = result.body;
  const afterCut = byteLength(after) < result.bytes && !!after;
  if (!entry.bodyTruncated && !afterCut) return { before, after };
  const n = Math.min(before.length, after.length);
  const which = [entry.bodyTruncated ? 'original body was recorded truncated' : '', afterCut ? 'new body was cut at the resend limit' : ''].filter(Boolean).join(' and ');
  return { before: before.slice(0, n), after: after.slice(0, n), note: `${which}: only the first ${n} chars of each were compared` };
}

const cutTo = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

type Compared = AccessRow | { declined: ToolOutput };

async function compareOne(id: string, as: string, ctx: ToolContext, diffsLeft: number, maxShown: number): Promise<Compared> {
  const entry = networkLog.entries.find((e) => e.key === id && e.tabId === ctx.browser.tabId);
  if (!entry) return { id, method: '?', url: '(not found)', skipped: 'no request with this id in this tab; use an id from list_requests' };
  const method = entry.method.toUpperCase();
  const masked = (url: string) => shown('url', url, maskedPolicy(maskContextOf(ctx)));
  if (!SENDABLE.has(method)) return { id, method, url: masked(entry.url), skipped: `${method} is not GET or HEAD` };
  const beforeLength = { status: entry.status, length: entry.responseBody != null && !entry.responseBodyBase64 ? byteLength(entry.responseBody) : entry.encodedSize };
  const done = await resendOnce({ id, as, note: `compare_access as ${as}` }, ctx);
  if ('text' in done) return done.declined ? { declined: done } : { id, method, url: masked(entry.url), before: beforeLength, verdict: 'error', error: done.text.split('\n')[0] };
  const { result } = done;
  const show = doneShow(done);
  const bodies = comparable(entry, result);
  const verdict = classifyAccess({ status: entry.status, body: bodies.before }, { status: result.status, body: bodies.after, location: result.redirectTo });
  const keyDiff = verdict === 'different' && diffsLeft > 0 ? keyDiffWords(show('body', bodies.before), show('body', bodies.after)) : undefined;
  const note = [bodies.note, ...leftWords(done.prepared.left), done.prepared.withheld].filter(Boolean).join('; ');
  return {
    id,
    method,
    url: show('url', entry.url),
    before: beforeLength,
    after: { status: result.status, length: result.bytes },
    verdict,
    ...(keyDiff ? { keyDiff: cutTo(keyDiff, maxShown) } : {}),
    ...(note ? { note } : {}),
  };
}

/** The usual declined result, with the rows compared before the decline. */
function declinedRun(declined: ToolOutput, rows: readonly AccessRow[], as: string, ctx: ToolContext): ToolOutput {
  const before = rows.length ? `\n\nCompared before the decline:\n${accessText(rows, as)}` : '';
  const text = `${declined.text} compare_access stopped here; the remaining ids were not sent.${before}`;
  return { ...declined, text: maskedPolicy(maskContextOf(ctx)).mask(text) };
}

export async function compareAccessTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const list = ids(args.ids);
  if (!list.length || list.length > COMPARE_ACCESS.maxIds) return { text: `compare_access takes 1 to ${COMPARE_ACCESS.maxIds} request ids from list_requests (got ${list.length}).`, error: true };
  const as = typeof args.as === 'string' ? args.as.trim() : '';
  if (!as) return { text: 'compare_access needs as: the name of an identity the user saved, or "anonymous".', error: true };
  const locked = identityRefusal(ctx, as);
  if (locked) return { text: locked, error: true };
  const target = resolveAs(as, await listIdentities());
  if (typeof target === 'object' && 'error' in target) return { text: target.error, error: true };
  const name = target === ANONYMOUS ? ANONYMOUS : target.name;
  const maxShown = Math.min(COMPARE_ACCESS.bodyMax, Math.max(COMPARE_ACCESS.bodyMin, Math.floor(Number(args.max_body_chars) || COMPARE_ACCESS.bodyDefault)));
  const rows: AccessRow[] = [];
  for (const id of list) {
    if (ctx.signal?.aborted) break;
    const diffsLeft = COMPARE_ACCESS.keyDiffRows - rows.filter((r) => r.keyDiff).length;
    const row = await compareOne(id, name, ctx, diffsLeft, maxShown);
    // A decline ends the run: the user said no to this kind of resend.
    if ('declined' in row) return declinedRun(row.declined, rows, name, ctx);
    rows.push(row);
  }
  // Each row's address went through shown; keyDiff holds key names from masked bodies.
  return { text: maskedPolicy(maskContextOf(ctx)).mask(accessText(rows, name)) };
}
