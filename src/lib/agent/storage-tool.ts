/**
 * get_storage: the tab's cookies (over the debugger, so HttpOnly ones are listed too) and the
 * local and session storage of the page and of its frames whose origin the site limit allows, read
 * in an isolated world (the DOMStorage domain is not open to extensions; page scripts never run in
 * that world). Reads only; nothing is sent to the site.
 */
import { debuggerManager } from '../browser/debugger';
import { readStorageArgs, storageText, type CookieInfo, type StorageItem } from '../recon/storage';
import { isRawSite } from './request-tools';
import { siteRefusal } from './sites';
import type { ToolContext, ToolOutput } from './tools';

interface CdpFrame {
  frame: { id: string; url: string };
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

interface PageFrame {
  frameId?: string;
  url: string;
}

function framesOf(tree: CdpFrame): PageFrame[] {
  return [{ frameId: tree.frame.id, url: tree.frame.url }, ...(tree.childFrames ?? []).flatMap(framesOf)];
}

/** Name of the isolated world storage is read in: page scripts never run there. */
const WORLD_NAME = 'palinurus-storage';

/** Both storage areas as [key, value] pairs, or the error text when an area cannot be opened. */
const READ_STORAGE = `(() => {
  const read = (get) => {
    try {
      const s = get();
      const out = [];
      for (let i = 0; i < s.length; i++) { const k = s.key(i); out.push([k, s.getItem(k) ?? '']); }
      return out;
    } catch (e) { return String(e && e.message ? e.name + ': ' + e.message : e); }
  };
  return { local: read(() => localStorage), session: read(() => sessionStorage) };
})()`;

type AreaRead = [string, string][] | string;

const AREA_NAME = { local: 'localStorage', session: 'sessionStorage' } as const;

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

async function readFrameStorage(tabId: number, frameId: string): Promise<{ local: AreaRead; session: AreaRead }> {
  const world = await debuggerManager.send<{ executionContextId: number }>(tabId, 'Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME });
  const r = await debuggerManager.send<{ result?: { value?: { local: AreaRead; session: AreaRead } }; exceptionDetails?: { text?: string } }>(tabId, 'Runtime.evaluate', {
    expression: READ_STORAGE,
    contextId: world.executionContextId,
    returnByValue: true,
    silent: true,
  });
  if (!r.result?.value) throw new Error(r.exceptionDetails?.text ?? 'the frame returned nothing');
  return r.result.value;
}

interface Origins {
  allowed: { origin: string; url: string; frameId?: string }[];
  notes: string[];
}

/** The page's origin and its frames', those the site limit refuses named in a note. */
async function pageOrigins(tabId: number, tabUrl: string, ctx: ToolContext): Promise<Origins> {
  const tree = await debuggerManager.send<{ frameTree: CdpFrame }>(tabId, 'Page.getFrameTree').catch(() => undefined);
  const frames = tree ? framesOf(tree.frameTree) : [{ url: tabUrl }];
  const seen = new Map<string, PageFrame>();
  for (const f of frames) {
    const origin = originOf(f.url);
    if (origin && !seen.has(origin)) seen.set(origin, f);
  }
  if (!seen.size && originOf(tabUrl)) seen.set(originOf(tabUrl)!, { url: tabUrl });
  const all = [...seen.entries()].map(([origin, f]) => ({ origin, url: f.url, frameId: f.frameId }));
  const refused = ctx.sites ? all.filter((o) => siteRefusal(o.url, ctx.sites!)) : [];
  const allowed = all.filter((o) => !refused.includes(o)).slice(0, MAX_ORIGINS);
  const notes = [
    ...refused.map((o) => `Storage and cookies of ${o.origin} (a frame) were left out: the site limit does not allow it.`),
    ...(all.length - refused.length > MAX_ORIGINS ? [`Only the first ${MAX_ORIGINS} origins of the page's frames were read.`] : []),
  ];
  return { allowed, notes };
}

function areaItems(origin: string, area: StorageItem['area'], read: AreaRead): { items: StorageItem[]; notes: string[] } {
  if (typeof read === 'string') return { items: [], notes: [`${AREA_NAME[area]} of ${origin} could not be read: ${read}`] };
  return { items: read.map(([key, value]) => ({ origin, area, key: String(key), value: String(value) })), notes: [] };
}

async function readItems(tabId: number, origins: Origins['allowed']): Promise<{ items: StorageItem[]; notes: string[] }> {
  const parts = await Promise.all(
    origins.map(async ({ origin, frameId }) => {
      if (!frameId) return { items: [], notes: [`Storage of ${origin} could not be read: the page's frames were not available. Reload the page and try again.`] };
      try {
        const read = await readFrameStorage(tabId, frameId);
        const local = areaItems(origin, 'local', read.local);
        const session = areaItems(origin, 'session', read.session);
        return { items: [...local.items, ...session.items], notes: [...local.notes, ...session.notes] };
      } catch (e) {
        return { items: [], notes: [`Storage of ${origin} could not be read: ${e instanceof Error ? e.message : String(e)}`] };
      }
    }),
  );
  return { items: parts.flatMap((p) => p.items), notes: parts.flatMap((p) => p.notes) };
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
