/** The site limit around actions: refusing an action before it runs, and stopping a run whose page (or one of its frames) left the allowed sites. */
import type { BrowserController } from '../browser/actions';
import { maskContextOf } from '../mask/context';
import { policyFor, shown, type MaskContext } from '../mask';
import { pressRefusal } from './site-press';
import { siteRefusal, type SitePolicy } from './sites';
import type { ToolContext, ToolOutput } from './tools';

/** The context the stop messages need: the limit, and how addresses are masked. */
type GuardContext = Pick<ToolContext, 'sites' | 'activeSecrets' | 'turnSecrets' | 'seenSecrets' | 'vault' | 'rawRequestSites'>;

/** Why the site limit refuses this action before it runs, or undefined. */
export async function siteLimitRefusal(name: string, args: Record<string, unknown>, b: BrowserController, sites: SitePolicy, mctx: MaskContext): Promise<string | undefined> {
  if (name === 'navigate') {
    const why = siteRefusal(String(args.url ?? ''), sites);
    return why && `Not opened: ${why} Only the allowed sites can be opened; tell the user if the task needs another one.`;
  }
  // On a page outside the limit (where the chat started, say) the AI may only look, or navigate away.
  const tab = await b.tab();
  const here = tab.url || tab.pendingUrl || '';
  const hereWhy = here ? siteRefusal(here, sites) : undefined;
  if (hereWhy) return `"${name}" is not allowed on this page: ${hereWhy} You can read it, or use navigate to open an allowed site.`;
  // Where the press goes, when the page shows it: refused before anything is sent.
  return pressRefusal(name, args, b, sites, mctx, here);
}

/** The tab's address and why the site limit refuses it, when it is outside the allowed sites. */
export async function offSite(b: BrowserController, sites: SitePolicy): Promise<{ url: string; why: string } | undefined> {
  const tab = await b.tab().catch(() => null);
  const url = tab?.pendingUrl || tab?.url || '';
  const why = url ? siteRefusal(url, sites) : undefined;
  return why ? { url, why: why.replace(/\.$/, '') } : undefined;
}

const urlText = (url: string, mctx: MaskContext): string => shown('url', url, policyFor(url, mctx));

/**
 * After an action: a redirect, a script or a form can still take the page off the allowed sites.
 * The page is sent back once and the run stops, so the AI does not keep working there; nothing of
 * that page is returned.
 */
async function leftSites(b: BrowserController, sites: SitePolicy, wentBack: boolean, mctx: MaskContext): Promise<string | undefined> {
  const off = await offSite(b, sites);
  if (!off) return undefined;
  // go_back that left the sites is undone by going forward, anything else by going back.
  const undo = wentBack ? chrome.tabs.goForward(b.tabId).then(() => b.settle()) : b.back();
  const back = await undo.then(
    () => (wentBack ? ' and went forward again' : ' and went back'),
    () => '',
  );
  return `Stopped: the page went to ${urlText(off.url, mctx)}, outside the allowed sites (${off.why})${back}. Its content is not shown. The run ends here; tell the user what happened.`;
}

/** The result that ends the run when an action (or evaluate_js) took the page off the allowed sites, or undefined. */
export async function siteLimitStop(b: BrowserController, ctx: GuardContext, wentBack = false): Promise<ToolOutput | undefined> {
  if (!ctx.sites) return undefined;
  const left = await leftSites(b, ctx.sites, wentBack, maskContextOf(ctx));
  return left ? { text: left, error: true, fatal: true } : undefined;
}

/** Frame id → address, before a press (see frameLeftSites); undefined when the page (or a test double) cannot say. */
export async function frameAddresses(b: BrowserController): Promise<Map<number, string> | undefined> {
  if (typeof b.frameUrls !== 'function') return undefined;
  const frames = await b.frameUrls().catch(() => undefined);
  return frames && new Map(frames.map((f) => [f.frameId, f.url]));
}

/**
 * After a press: a frame of the page that was on an allowed site and now shows a site outside the
 * limit went there through the press (a form or script inside it). Frames that were outside the
 * limit already (an ad changing) and new frames do not count; the tab itself is checked by siteLimitStop.
 */
export async function frameLeftSites(b: BrowserController, ctx: GuardContext, before: Map<number, string> | undefined, after?: Map<number, string>): Promise<string | undefined> {
  if (!ctx.sites || !before) return undefined;
  const sites = ctx.sites;
  after ??= (await frameAddresses(b)) ?? new Map<number, string>();
  const allowedWeb = (url: string | undefined) => !!url && /^https?:/i.test(url) && !siteRefusal(url, sites);
  for (const [frameId, url] of after) {
    if (frameId === 0 || !/^https?:/i.test(url) || !allowedWeb(before.get(frameId))) continue;
    const why = siteRefusal(url, sites);
    if (why) return `Stopped: a frame of the page went to ${urlText(url, maskContextOf(ctx))}, outside the allowed sites (${why.replace(/\.$/, '')}). Its content is not shown. The run ends here; tell the user what happened.`;
  }
  return undefined;
}

/** New frames named in one note at most; the rest are counted. */
const MAX_NEW_FRAMES_NAMED = 3;

/**
 * After a press: frames that appeared in the page on a site outside the limit (a payment or sign-in
 * box, or an ad). Nothing stops: the AI can neither read nor press inside them, so it is told, and
 * tells the user when the task needs one. '' when there are none.
 */
export function newOffSiteFrames(ctx: GuardContext, before: Map<number, string> | undefined, after: Map<number, string> | undefined): string {
  if (!ctx.sites || !before || !after) return '';
  const sites = ctx.sites;
  const fresh = [...after].filter(([id, url]) => id !== 0 && !before.has(id) && /^https?:/i.test(url) && !!siteRefusal(url, sites)).map(([, url]) => url);
  const urls = [...new Set(fresh)];
  if (!urls.length) return '';
  const mctx = maskContextOf(ctx);
  const named = urls.slice(0, MAX_NEW_FRAMES_NAMED).map((url) => urlText(url, mctx));
  const more = urls.length > named.length ? ` and ${urls.length - named.length} more` : '';
  const which = urls.length === 1 ? 'A frame' : 'Frames';
  return `${which} of ${named.join(', ')}${more}, outside the allowed sites, opened in the page: you cannot read it or act in it. If the task needs it (a payment or sign-in box, say), tell the user it is outside the allowed sites; an ad can be ignored.`;
}
