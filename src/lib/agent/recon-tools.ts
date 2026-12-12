/** endpoint_map and check_security_headers: read the recorded requests, send nothing. */
import type { NetEntry } from '../browser/network';
import { buildEndpointMap, endpointMapText } from '../recon/endpoints';
import { findingsText, HEADER_CHECKS, runHeaderChecks, type ObservedResponse } from '../recon/header-checks';
import { registrableSite } from '../recon/target';
import { parseBool } from './history';
import type { ToolOutput } from './tools';
import { entryPolicy, maskedPolicy, shown, type MaskContext } from '../mask';

/** check_security_headers reads at most this many API answers besides the page. */
export const HEADER_CHECK_API_MAX = 30;
const API_TYPES = new Set(['XHR', 'Fetch']);

const optionalText = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function endpointMapTool(args: Record<string, unknown>, entries: readonly NetEntry[]): ToolOutput {
  const map = buildEndpointMap(entries, { host: optionalText(args.host), pathPrefix: optionalText(args.path_prefix), includeStatic: parseBool(args.include_static, false) });
  return { text: endpointMapText(map, { offset: Number(args.offset) || 0, limit: Number(args.limit) || undefined }) };
}

function siteOf(url: string): string {
  try {
    return registrableSite(new URL(url).hostname);
  } catch {
    return '';
  }
}

const withoutHash = (url: string) => url.replace(/#.*$/, '');

/** The page's own document: the newest one at the tab's address, else the newest document. */
function mainDocument(entries: readonly NetEntry[], tabUrl: string): NetEntry | undefined {
  const docs = entries.filter((e) => e.resourceType === 'Document' && !e.failed && e.responseHeaders).sort((a, b) => b.startedAt - a.startedAt);
  return docs.find((e) => withoutHash(e.url) === withoutHash(tabUrl)) ?? docs[0];
}

function observed(e: NetEntry, pageUrl: string): ObservedResponse {
  return { id: e.key, url: e.url, resourceType: e.resourceType, status: e.status, requestHeaders: e.requestHeaders, responseHeaders: e.responseHeaders ?? {}, pageUrl };
}

export function securityHeadersTool(args: Record<string, unknown>, entries: readonly NetEntry[], tabUrl: string, ctx: MaskContext): ToolOutput {
  // Findings quote addresses: each address is masked under its request's policy before any check cuts it.
  // Header values stay whole for the checks (cookie flags, CSP); the findings text is masked as a whole below.
  const observedMasked = (e: NetEntry, pageUrl: string): ObservedResponse => ({ ...observed(e, pageUrl), url: shown('url', e.url, entryPolicy(e, ctx)) });
  const id = optionalText(args.id)?.replace(/^\[|\]$/g, '');
  const target = id ? entries.find((e) => e.key === id) : mainDocument(entries, tabUrl);
  if (!target) {
    return {
      text: id
        ? `No request with the id "${id}" in this tab. Use an id in brackets from list_requests.`
        : 'No page document was recorded for this tab. Reload the page while the Palinurus panel is open, then call this again. Nothing was sent.',
      error: true,
    };
  }
  if (!target.responseHeaders) return { text: `[${target.key}] has no recorded response headers (it failed or is still pending). Nothing was sent.`, error: true };
  const pageUrl = target.resourceType === 'Document' ? target.url : tabUrl;
  const site = siteOf(target.url);
  const api = parseBool(args.include_api, true)
    ? entries
        .filter((e) => e !== target && API_TYPES.has(e.resourceType) && e.responseHeaders && !e.failed && siteOf(e.url) === site)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, HEADER_CHECK_API_MAX)
    : [];
  const checked = [target, ...api];
  const findings = runHeaderChecks(checked.map((e) => observedMasked(e, pageUrl)));
  // Plain-http resources are looked for among every recorded request of the page, images included.
  const others = entries.filter((e) => !checked.includes(e) && e.url.startsWith('http:'));
  const mixed = runHeaderChecks(
    others.map((e) => observedMasked(e, pageUrl)),
    HEADER_CHECKS.filter((c) => c.id === 'mixed-content'),
  );
  return { text: shown('text', findingsText([...findings, ...mixed], checked.length), maskedPolicy(ctx)) };
}
