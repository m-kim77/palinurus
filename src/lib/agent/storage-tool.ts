/**
 * get_storage: the tab's cookies (over the debugger, so HttpOnly ones are listed too) and the
 * local and session storage of the page and of its frames whose origin the site limit allows.
 * Reads only; nothing is sent to the site.
 */
import { debuggerManager } from '../browser/debugger';
import { readStorageArgs, storageText, type CookieInfo, type StorageItem } from '../recon/storage';
import { isRawSite } from './request-tools';
import { siteRefusal } from './sites';
import type { ToolContext, ToolOutput } from './tools';

interface CdpFrame {
  frame: { url: string; securityOrigin?: string };
  childFrames?: CdpFrame[];
}

interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  size: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
  partitionKey?: unknown;
}

const SAME_SITE = new Set(['Strict', 'Lax', 'None']);
/** Frames read at most: a page with hundreds of ad frames is not read frame by frame. */
const MAX_ORIGINS = 20;

function originOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

function frameUrls(tree: CdpFrame): string[] {
  return [tree.frame.url, ...(tree.childFrames ?? []).flatMap(frameUrls)];
}

function toCookie(c: CdpCookie): CookieInfo {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.expires,
    size: c.size,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    ...(c.sameSite && SAME_SITE.has(c.sameSite) ? { sameSite: c.sameSite as CookieInfo['sameSite'] } : {}),
    ...(c.partitionKey ? { partitioned: true } : {}),
  };
}

async function readArea(tabId: number, origin: string, area: StorageItem['area']): Promise<StorageItem[]> {
  const r = await debuggerManager.send<{ entries: [string, string][] }>(tabId, 'DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: area === 'local' } });
  return (r.entries ?? []).map(([key, value]) => ({ origin, area, key, value }));
}

interface Origins {
  allowed: { origin: string; url: string }[];
  notes: string[];
}

/** The page's origin and its frames', those the site limit refuses named in a note. */
async function pageOrigins(tabId: number, tabUrl: string, ctx: ToolContext): Promise<Origins> {
  const tree = await debuggerManager.send<{ frameTree: CdpFrame }>(tabId, 'Page.getFrameTree').catch(() => undefined);
  const urls = tree ? frameUrls(tree.frameTree) : [tabUrl];
  const seen = new Map<string, string>();
  for (const url of [tabUrl, ...urls]) {
    const origin = originOf(url);
    if (origin && !seen.has(origin)) seen.set(origin, url);
  }
  const all = [...seen.entries()].map(([origin, url]) => ({ origin, url }));
  const refused = ctx.sites ? all.filter((o) => siteRefusal(o.url, ctx.sites!)) : [];
  const allowed = all.filter((o) => !refused.includes(o)).slice(0, MAX_ORIGINS);
  const notes = [
    ...refused.map((o) => `Storage and cookies of ${o.origin} (a frame) were left out: the site limit does not allow it.`),
    ...(all.length - refused.length > MAX_ORIGINS ? [`Only the first ${MAX_ORIGINS} origins of the page's frames were read.`] : []),
  ];
  return { allowed, notes };
}

async function readItems(tabId: number, origins: Origins['allowed']): Promise<{ items: StorageItem[]; notes: string[] }> {
  await debuggerManager.send(tabId, 'DOMStorage.enable').catch(() => undefined);
  const items: StorageItem[] = [];
  const notes: string[] = [];
  try {
    for (const { origin } of origins) {
      for (const area of ['local', 'session'] as const) {
        try {
          items.push(...(await readArea(tabId, origin, area)));
        } catch (e) {
          notes.push(`${area === 'local' ? 'localStorage' : 'sessionStorage'} of ${origin} could not be read: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  } finally {
    await debuggerManager.send(tabId, 'DOMStorage.disable').catch(() => undefined);
  }
  return { items, notes };
}

export async function getStorageTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const tabId = ctx.browser.tabId;
  const tab = await ctx.browser.tab().catch(() => undefined);
  const tabUrl = tab?.url ?? '';
  if (!originOf(tabUrl)) return { text: `get_storage reads http and https pages only; this tab shows ${tabUrl || 'no page'}. Nothing was read.`, error: true };
  const refused = ctx.sites ? siteRefusal(tabUrl, ctx.sites) : undefined;
  if (refused) return { text: `Not read: ${refused}`, error: true };
  const parsed = readStorageArgs(args);
  try {
    const origins = await pageOrigins(tabId, tabUrl, ctx);
    const wantCookies = parsed.kind === 'all' || parsed.kind === 'cookies';
    const cookies = wantCookies ? ((await debuggerManager.send<{ cookies: CdpCookie[] }>(tabId, 'Network.getCookies', { urls: origins.allowed.map((o) => o.url) })).cookies ?? []).map(toCookie) : [];
    const read = parsed.kind === 'cookies' ? { items: [], notes: [] } : await readItems(tabId, origins.allowed);
    const raw = ctx.rawRequestSites ?? [];
    const text = storageText({ cookies, items: read.items, notes: [...origins.notes, ...read.notes] }, parsed, { rawFor: (url) => isRawSite(url, raw), now: Date.now(), https: tabUrl.startsWith('https:') });
    return { text };
  } catch (e) {
    return { text: `The tab's storage could not be read: ${e instanceof Error ? e.message : String(e)}. Reload the page and try again.`, error: true };
  }
}
