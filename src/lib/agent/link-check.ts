import { t } from '../i18n';
import { siteRefusal } from './sites';
import type { ToolContext, ToolOutput } from './tools';

interface LinkResult {
  href: string;
  text: string;
  status: number | string;
  finalUrl?: string;
  ms: number;
  ok: boolean;
}

/** follow false (site limit): a redirect is reported, not followed, since its target may be another site. */
async function probeLink(url: string, signal?: AbortSignal, follow = true): Promise<Omit<LinkResult, 'href' | 'text'>> {
  const t0 = Date.now();
  const attempt = async (method: 'HEAD' | 'GET') => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(url, { method, redirect: follow ? 'follow' : 'manual', credentials: 'include', signal: ctrl.signal, cache: 'no-store' });
      if (method === 'GET') await res.body?.cancel().catch(() => {});
      return res;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
  try {
    let res = await attempt('HEAD');
    if (res.type === 'opaqueredirect') return { status: 'redirect (not followed)', ms: Date.now() - t0, ok: true };
    if (res.status === 405 || res.status === 501 || res.status === 403 || res.status === 400) res = await attempt('GET');
    if (res.type === 'opaqueredirect') return { status: 'redirect (not followed)', ms: Date.now() - t0, ok: true };
    return { status: res.status, finalUrl: res.url !== url ? res.url : undefined, ms: Date.now() - t0, ok: res.ok };
  } catch (e) {
    const msg = (e as Error).name === 'AbortError' ? 'timeout' : (e as Error).message;
    return { status: `ERR ${msg}`.slice(0, 60), ms: Date.now() - t0, ok: false };
  }
}

export async function checkLinks(ctx: ToolContext, sameOrigin: boolean, max: number): Promise<ToolOutput> {
  const { origin, links } = await ctx.browser.links();
  const inLimit = ctx.sites ? links.filter((l) => !siteRefusal(l.href, ctx.sites!)) : links;
  const candidates = sameOrigin ? inLimit.filter((l) => l.href.startsWith(origin + '/') || l.href === origin) : inLimit;
  const chosen = candidates.slice(0, max);
  if (!chosen.length) return { text: `No ${sameOrigin ? 'same-site ' : ''}links found on this page (${links.length} links in total).` };
  const notes: string[] = [];
  if (inLimit.length < links.length) notes.push(`${links.length - inLimit.length} links outside the allowed sites skipped`);
  if (inLimit.length > candidates.length) notes.push(`${inLimit.length - candidates.length} external links skipped; same_origin=false checks them too`);
  if (candidates.length > chosen.length) notes.push(`${candidates.length - chosen.length} more not checked (raise max)`);
  const results: LinkResult[] = new Array(chosen.length);
  let next = 0;
  const worker = async () => {
    while (next < chosen.length && !ctx.signal?.aborted) {
      const i = next++;
      results[i] = { ...chosen[i], ...(await probeLink(chosen[i].href, ctx.signal, !ctx.sites)) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, chosen.length) }, worker));
  const done = results.filter(Boolean);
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
