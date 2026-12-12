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

/** Why the site limit refuses a connection, judged by its own URL (ws: and wss: read as http: and https:). */
function connectionRefusal(url: string, ctx: ToolContext): string | undefined {
  if (!ctx.sites) return undefined;
  return siteRefusal(url.replace(/^ws(s?):/i, 'http$1:'), ctx.sites);
}

function socketsTool(ctx: ToolContext): ToolOutput {
  const tabId = ctx.browser.tabId;
  const raw = ctx.rawRequestSites ?? [];
  const all = networkLog.frames.list(tabId);
  const allowed = all.filter((c) => !connectionRefusal(c.url, ctx));
  const out = all.length - allowed.length;
  const text = socketsText(allowed, networkLog.frames.droppedConnections(tabId), { raw: false, rawFor: (url) => isRawSite(url, raw) });
  return { text: out ? `${text}\n${out} connection${out === 1 ? ' was' : 's were'} left out: ${out === 1 ? 'its address is' : 'their addresses are'} outside the allowed sites.` : text };
}

function framesTool(args: Record<string, unknown>, ctx: ToolContext): ToolOutput {
  const parsed = readFrameArgs(args);
  const conn = networkLog.frames.list(ctx.browser.tabId).find((c) => c.id === parsed.id);
  if (!conn) return { text: `No connection "${parsed.id}" in this tab. Use an id like ws1 from list_sockets.`, error: true };
  const refused = connectionRefusal(conn.url, ctx);
  if (refused) return { text: `Not read: ${refused} Frames of a connection are read only when its own address is allowed.`, error: true };
  return { text: framesText(conn, parsed, { raw: isRawSite(conn.url, ctx.rawRequestSites ?? []) }) };
}

async function run(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  if (name === 'get_storage') return getStorageTool(args, ctx);
  if (name === 'search_sources') return searchSourcesTool(args, ctx);
  if (name === 'get_source') return getSourceTool(args, ctx);
  if (name === 'list_sockets') return socketsTool(ctx);
  if (name === 'get_frames') return framesTool(args, ctx);
  return compareAccessTool(args, ctx);
}

export async function reconDeepTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const out = await run(name, args, ctx);
  const mask = makeMaskFn(ctx);
  return mask ? { ...out, text: mask(out.text) } : out;
}
