/**
 * compare_access: each recorded GET/HEAD resent as another identity (or anonymous) through
 * resend_request's own path (target check, approval, rate limit, recording), and a table of how
 * each answer compares with the original. Anything else is listed as skipped.
 */
import { networkLog, redactUrl } from '../browser/network';
import { compareResponses } from '../recon/compare';
import { accessText, ANONYMOUS, classifyAccess, resolveAs, type AccessRow } from '../recon/identity';
import { listIdentities } from '../recon/identity-store';
import { resendOnce } from './resend-tool';
import { makeMaskFn } from './tool-mask';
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

async function compareOne(id: string, as: string, ctx: ToolContext, diffsLeft: number, maxBody: number): Promise<AccessRow> {
  const entry = networkLog.entries.find((e) => e.key === id && e.tabId === ctx.browser.tabId);
  if (!entry) return { id, method: '?', url: '(not found)', skipped: 'no request with this id in this tab; use an id from list_requests' };
  const method = entry.method.toUpperCase();
  if (!SENDABLE.has(method)) return { id, method, url: redactUrl(entry.url), skipped: `${method} is not GET or HEAD` };
  const done = await resendOnce({ id, as, note: `compare_access as ${as}` }, ctx);
  if ('text' in done) return { id, method, url: redactUrl(entry.url), before: { status: entry.status, length: entry.responseBody?.length ?? entry.encodedSize }, verdict: 'error', error: done.text.split('\n')[0] };
  const { result, scrub } = done;
  const before = (entry.responseBody ?? '').slice(0, maxBody);
  const after = result.body.slice(0, maxBody);
  const verdict = classifyAccess({ status: entry.status, body: before }, { status: result.status, body: after, location: result.redirectTo });
  const keyDiff = verdict === 'different' && diffsLeft > 0 ? keyDiffWords(scrub(before), scrub(after)) : undefined;
  return {
    id,
    method,
    url: done.raw ? entry.url : scrub(redactUrl(entry.url)),
    before: { status: entry.status, length: entry.responseBody?.length ?? entry.encodedSize },
    after: { status: result.status, length: result.bytes },
    verdict,
    ...(keyDiff ? { keyDiff } : {}),
  };
}

export async function compareAccessTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const list = ids(args.ids);
  if (!list.length || list.length > COMPARE_ACCESS.maxIds) return { text: `compare_access takes 1 to ${COMPARE_ACCESS.maxIds} request ids from list_requests (got ${list.length}).`, error: true };
  const as = typeof args.as === 'string' ? args.as.trim() : '';
  if (!as) return { text: 'compare_access needs as: the name of an identity the user saved, or "anonymous".', error: true };
  const target = resolveAs(as, await listIdentities());
  if (typeof target === 'object' && 'error' in target) return { text: target.error, error: true };
  const name = target === ANONYMOUS ? ANONYMOUS : target.name;
  const maxBody = Math.min(COMPARE_ACCESS.bodyMax, Math.max(COMPARE_ACCESS.bodyMin, Math.floor(Number(args.max_body_chars) || COMPARE_ACCESS.bodyDefault)));
  const rows: AccessRow[] = [];
  for (const id of list) {
    if (ctx.signal?.aborted) break;
    const diffsLeft = COMPARE_ACCESS.keyDiffRows - rows.filter((r) => r.keyDiff).length;
    const row = await compareOne(id, name, ctx, diffsLeft, maxBody);
    rows.push(row);
    // A decline ends the run: the user said no to this kind of resend.
    if (row.error && /declined/.test(row.error)) break;
  }
  const text = accessText(rows, name);
  const mask = makeMaskFn(ctx);
  return { text: mask ? mask(text) : text };
}
