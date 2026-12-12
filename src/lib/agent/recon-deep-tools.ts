/** Dispatch for the recon tools added after resend_request: storage, sources, sockets and the access comparison. */
import { networkLog } from '../browser/network';
import { framesText, readFrameArgs, socketsText } from '../recon/frames';
import { compareAccessTool } from './compare-access-tool';
import { isRawSite } from './request-tools';
import { getSourceTool, searchSourcesTool } from './sources-tool';
import { siteRefusal } from './sites';
import { getStorageTool } from './storage-tool';
import { makeMaskFn } from './tool-mask';
import type { ToolContext, ToolOutput } from './tools';

export const RECON_DEEP_TOOLS = new Set(['get_storage', 'search_sources', 'get_source', 'list_sockets', 'get_frames', 'compare_access']);

function socketsTool(ctx: ToolContext): ToolOutput {
  const tabId = ctx.browser.tabId;
  const raw = ctx.rawRequestSites ?? [];
  return { text: socketsText(networkLog.frames.list(tabId), networkLog.frames.droppedConnections(tabId), { raw: false, rawFor: (url) => isRawSite(url, raw) }) };
}

function framesTool(args: Record<string, unknown>, ctx: ToolContext): ToolOutput {
  const parsed = readFrameArgs(args);
  const conn = networkLog.frames.list(ctx.browser.tabId).find((c) => c.id === parsed.id);
  if (!conn) return { text: `No connection "${parsed.id}" in this tab. Use an id like ws1 from list_sockets.`, error: true };
  return { text: framesText(conn, parsed, { raw: isRawSite(conn.url, ctx.rawRequestSites ?? []) }) };
}

/** Frames recorded for a tab whose page the site limit refuses are not read. */
async function socketTabRefusal(ctx: ToolContext): Promise<ToolOutput | undefined> {
  if (!ctx.sites) return undefined;
  const url = (await ctx.browser.tab().catch(() => undefined))?.url ?? '';
  const refused = siteRefusal(url, ctx.sites);
  return refused ? { text: `Not read: ${refused}`, error: true } : undefined;
}

async function run(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  if (name === 'get_storage') return getStorageTool(args, ctx);
  if (name === 'search_sources') return searchSourcesTool(args, ctx);
  if (name === 'get_source') return getSourceTool(args, ctx);
  if (name === 'list_sockets' || name === 'get_frames') {
    const refused = await socketTabRefusal(ctx);
    if (refused) return refused;
    return name === 'list_sockets' ? socketsTool(ctx) : framesTool(args, ctx);
  }
  return compareAccessTool(args, ctx);
}

export async function reconDeepTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const out = await run(name, args, ctx);
  const mask = makeMaskFn(ctx);
  return mask ? { ...out, text: mask(out.text) } : out;
}
