import { t } from '../i18n';
import { AddressRefused, chromeNetWatch, guardedFetch, type AddressGuard, type GuardedFetchDeps } from '../web/guarded-fetch';
import { siteRefusal } from './sites';
import type { ToolContext, ToolOutput } from './tools';

interface LinkResult {
  href: string;
  text: string;
  status: number | string;
  finalUrl?: string;
  ms: number;
  ok: boolean;
  /** Refused by the address rules (web/guarded-fetch.ts): nothing, or nothing more, was sent. */
  refused?: boolean;
}

/** How the links are requested: the extension's fetch, and Chrome's report of each answer. */
export type LinkCheckDeps = GuardedFetchDeps;

const defaultDeps = (): LinkCheckDeps => ({ fetch: (...a: Parameters<typeof fetch>) => fetch(...a), watch: chromeNetWatch() });

const PROBE_TIMEOUT_MS = 12_000;
const WORKERS = 6;

/**
 * One link, with the user's cookies (a page behind a sign-in is checked as the user sees it), under
 * the address rules: no private-network host of another page, redirects followed by hand with each
 * new address checked (the site limit included) before it is requested.
 */
async function probeLink(url: string, guard: AddressGuard, deps: LinkCheckDeps): Promise<Omit<LinkResult, 'href' | 'text'>> {
  const t0 = Date.now();
  const attempt = async (method: 'HEAD' | 'GET') => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    guard.signal?.addEventListener('abort', onAbort);
    try {
      const res = await guardedFetch(url, { method, credentials: 'include', signal: ctrl.signal, cache: 'no-store' }, guard, deps);
      if (method === 'GET') await res.body?.cancel().catch(() => {});
      return res;
    } finally {
      clearTimeout(timer);
      guard.signal?.removeEventListener('abort', onAbort);
    }
  };
  try {
    let res = await attempt('HEAD');
    if (res.status === 405 || res.status === 501 || res.status === 403 || res.status === 400) res = await attempt('GET');
    const finalUrl = res.url || url;
    return { status: res.status, finalUrl: finalUrl !== url ? finalUrl : undefined, ms: Date.now() - t0, ok: res.ok };
  } catch (e) {
    if (e instanceof AddressRefused) return { status: `not checked: ${e.message}`, ms: Date.now() - t0, ok: true, refused: true };
    const msg = (e as Error).name === 'AbortError' ? 'timeout' : (e as Error).message;
    return { status: `ERR ${msg}`.slice(0, 60), ms: Date.now() - t0, ok: false };
  }
}

export async function checkLinks(ctx: ToolContext, sameOrigin: boolean, max: number, deps: LinkCheckDeps = defaultDeps()): Promise<ToolOutput> {
  const { origin, links } = await ctx.browser.links();
  const inLimit = ctx.sites ? links.filter((l) => !siteRefusal(l.href, ctx.sites!)) : links;
  const candidates = sameOrigin ? inLimit.filter((l) => l.href.startsWith(origin + '/') || l.href === origin) : inLimit;
  const chosen = candidates.slice(0, max);
  if (!chosen.length) return { text: `No ${sameOrigin ? 'same-site ' : ''}links found on this page (${links.length} links in total).` };
  const notes: string[] = [];
  if (inLimit.length < links.length) notes.push(`${links.length - inLimit.length} links outside the allowed sites skipped`);
  if (inLimit.length > candidates.length) notes.push(`${inLimit.length - candidates.length} external links skipped; same_origin=false checks them too`);
  if (candidates.length > chosen.length) notes.push(`${candidates.length - chosen.length} more not checked (raise max)`);
  const guard: AddressGuard = { pageUrl: origin, sites: ctx.sites, signal: ctx.signal };
  const results: LinkResult[] = new Array(chosen.length);
  let next = 0;
  const worker = async () => {
    while (next < chosen.length && !ctx.signal?.aborted) {
      const i = next++;
      results[i] = { ...chosen[i], ...(await probeLink(chosen[i].href, guard, deps)) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(WORKERS, chosen.length) }, worker));
  const done = results.filter(Boolean);
  const refused = done.filter((r) => r.refused).length;
  if (refused) notes.push(`${refused} not checked: a private-network address or a redirect the rules refuse, shown in the table`);
  const broken = done.filter((r) => !r.ok);
  const suspicious = broken.filter((r) => r.status === 403 || r.status === 429 || r.status === 401);
  const lines = [
    `Checked ${done.length} ${sameOrigin ? 'same-site ' : ''}links${notes.length ? ` (${notes.join('; ')})` : ''}: ${broken.length} broken.`,
    ...broken.slice(0, 30).map((r) => `- ${r.status} ${r.href}${r.text ? ` ("${r.text}")` : ''}`),
  ];
  if (broken.length > 30) lines.push(`(+${broken.length - 30} more in the table)`);
  if (suspicious.length) lines.push('401/403/429 can be bot protection or a login requirement rather than a broken link; open one to verify.');
  return {
    text: lines.join('\n'),
    table: {
      title: t('링크 점검', 'Link check'),
      columns: ['status', 'text', 'url', 'ms'],
      rows: done.sort((a, b) => Number(a.ok) - Number(b.ok)).map((r) => [String(r.status), r.text, r.href + (r.finalUrl ? ` → ${r.finalUrl}` : ''), String(r.ms)]),
    },
  };
}
