/** The site limit around actions: refusing an action before it runs, and stopping a run whose page left the allowed sites. */
import type { BrowserController } from '../browser/actions';
import { parseRef } from './history';
import { siteRefusal, type SitePolicy } from './sites';
import type { ToolContext, ToolOutput } from './tools';

/** Why the site limit refuses this action before it runs, or undefined. */
export async function siteLimitRefusal(name: string, args: Record<string, unknown>, b: BrowserController, sites: SitePolicy): Promise<string | undefined> {
  if (name === 'navigate') {
    const why = siteRefusal(String(args.url ?? ''), sites);
    return why && `Not opened: ${why} Only the allowed sites can be opened; tell the user if the task needs another one.`;
  }
  // On a page outside the limit (where the chat started, say) the AI may only look, or navigate away.
  const tab = await b.tab();
  const here = tab.url || tab.pendingUrl || '';
  const hereWhy = here ? siteRefusal(here, sites) : undefined;
  if (hereWhy) return `"${name}" is not allowed on this page: ${hereWhy} You can read it, or use navigate to open an allowed site.`;
  if (name === 'click') {
    const to = await b.navTarget(parseRef(args.ref));
    const why = /^https?:/i.test(to) ? siteRefusal(to, sites) : undefined;
    if (why) return `Not clicked: [${args.ref}] leads to ${to}, and ${why} Only the allowed sites can be opened.`;
  }
  return undefined;
}

/** The tab's address and why the site limit refuses it, when it is outside the allowed sites. */
export async function offSite(b: BrowserController, sites: SitePolicy): Promise<{ url: string; why: string } | undefined> {
  const tab = await b.tab().catch(() => null);
  const url = tab?.pendingUrl || tab?.url || '';
  const why = url ? siteRefusal(url, sites) : undefined;
  return why ? { url, why: why.replace(/\.$/, '') } : undefined;
}

/**
 * After an action: a redirect, a script or a form can still take the page off the allowed sites.
 * The page is sent back once and the run stops, so the AI does not keep working there.
 */
async function leftSites(b: BrowserController, sites: SitePolicy, wentBack: boolean): Promise<string | undefined> {
  const off = await offSite(b, sites);
  if (!off) return undefined;
  // go_back that left the sites is undone by going forward, anything else by going back.
  const undo = wentBack ? chrome.tabs.goForward(b.tabId).then(() => b.settle()) : b.back();
  const back = await undo.then(
    () => (wentBack ? ' and went forward again' : ' and went back'),
    () => '',
  );
  return `Stopped: the page went to ${off.url}, outside the allowed sites (${off.why})${back}. The run ends here; tell the user what happened.`;
}

/** The result that ends the run when an action (or evaluate_js) took the page off the allowed sites, or undefined. */
export async function siteLimitStop(b: BrowserController, ctx: Pick<ToolContext, 'sites'>, wentBack = false): Promise<ToolOutput | undefined> {
  if (!ctx.sites) return undefined;
  const left = await leftSites(b, ctx.sites, wentBack);
  return left ? { text: left, error: true, fatal: true } : undefined;
}
