/**
 * search_sources and get_source: the scripts the browser already loaded for the tab, read from
 * its resource tree (external scripts) and from each document's HTML (inline scripts). Nothing is
 * fetched from the site. Frames whose origin the site limit refuses are left out.
 */
import { debuggerManager } from '../browser/debugger';
import { sourceExcerpt } from '../recon/source-format';
import { runSourceSearch } from '../recon/source-search-run';
import { inlineScripts, readSourceSearchArgs, SOURCE_LIMITS, sourceSearchText, type Source } from '../recon/sources';
import { policyFor, shown, type MaskContext } from '../mask';
import { maskContextOf, typedSecretMask } from '../mask/context';
import { siteRefusal } from './sites';
import type { ToolContext, ToolOutput } from './tools';

interface CdpResource {
  url: string;
  type: string;
}

interface CdpFrameTree {
  frame: { id: string; url: string };
  resources: CdpResource[];
  childFrames?: CdpFrameTree[];
}

/** Where a script's text comes from, to read it again for get_source. */
interface ScriptRef {
  id: string;
  url: string;
  /** The address as the model may see it: masked under its own site's policy. Search filters and results use it. */
  shownUrl: string;
  frameId: string;
  /** For an inline script: its document's address and its index among the document's inline scripts. */
  inline?: { docUrl: string; index: number };
}

export const GET_SOURCE_LINES = { default: 20, max: 200 } as const;

/** The scripts of the latest search, per caller and tab, so get_source can take an id. */
const lastScripts = new Map<string, ScriptRef[]>();
const MAX_REMEMBERED = 20;

/** A document's inline scripts, parsed once per search. */
type InlineDocs = Map<string, { text: string; line: number }[]>;

const callerKey = (ctx: ToolContext) => `${ctx.clientId ?? 'panel'}:${ctx.browser.tabId}`;

function remember(key: string, refs: ScriptRef[]): void {
  lastScripts.delete(key);
  lastScripts.set(key, refs);
  if (lastScripts.size > MAX_REMEMBERED) lastScripts.delete(lastScripts.keys().next().value!);
}

function frames(tree: CdpFrameTree): CdpFrameTree[] {
  return [tree, ...(tree.childFrames ?? []).flatMap(frames)];
}

/** An address as the model may see it. */
function shownAddress(url: string, mctx: MaskContext): string {
  return shown('url', url, policyFor(url, mctx));
}

function decode(r: { content: string; base64Encoded: boolean }): string {
  if (!r.base64Encoded) return r.content;
  return new TextDecoder().decode(Uint8Array.from(atob(r.content), (c) => c.charCodeAt(0)));
}

async function resourceText(tabId: number, frameId: string, url: string): Promise<string> {
  return decode(await debuggerManager.send<{ content: string; base64Encoded: boolean }>(tabId, 'Page.getResourceContent', { frameId, url }));
}

/** Every script reference of the allowed frames, external first, then inline, in page order. */
async function scriptRefs(tabId: number, ctx: ToolContext): Promise<{ refs: ScriptRef[]; notes: string[]; docs: InlineDocs }> {
  const tree = (await debuggerManager.send<{ frameTree: CdpFrameTree }>(tabId, 'Page.getResourceTree')).frameTree;
  const mctx = maskContextOf(ctx);
  const named = (url: string) => shownAddress(url, mctx);
  const all = frames(tree);
  const allowed = ctx.sites ? all.filter((f) => !siteRefusal(f.frame.url, ctx.sites!)) : all;
  const notes = all.filter((f) => !allowed.includes(f)).map((f) => `scripts of the frame ${named(f.frame.url)} (left out: the site limit does not allow it)`);
  const seen = new Set<string>();
  const refs: ScriptRef[] = [];
  const docs: InlineDocs = new Map();
  for (const f of allowed) {
    for (const r of f.resources.filter((x) => x.type === 'Script' && !seen.has(x.url))) {
      seen.add(r.url);
      refs.push({ id: '', url: r.url, shownUrl: named(r.url), frameId: f.frame.id });
    }
  }
  for (const f of allowed) {
    const html = await resourceText(tabId, f.frame.id, f.frame.url).catch(() => undefined);
    if (html == null) {
      notes.push(`inline scripts of ${named(f.frame.url)} (its HTML was not available)`);
      continue;
    }
    const inline = inlineScripts(html);
    docs.set(f.frame.id, inline);
    const doc = f.frame.url.replace(/#.*$/, '');
    inline.forEach((s, index) => {
      const suffix = `#inline-${index + 1} (line ${s.line})`;
      refs.push({ id: '', url: `${doc}${suffix}`, shownUrl: `${named(doc)}${suffix}`, frameId: f.frame.id, inline: { docUrl: f.frame.url, index } });
    });
  }
  return { refs: refs.map((r, i) => ({ ...r, id: `s${i + 1}` })), notes, docs };
}

async function textOf(tabId: number, ref: ScriptRef, docs?: InlineDocs): Promise<string> {
  if (!ref.inline) return resourceText(tabId, ref.frameId, ref.url);
  const inline = docs?.get(ref.frameId) ?? inlineScripts(await resourceText(tabId, ref.frameId, ref.inline.docUrl));
  const script = inline[ref.inline.index];
  if (!script) throw new Error('the document no longer has that inline script');
  return script.text;
}

interface Gathered {
  sources: Source[];
  unavailable: string[];
  cappedAt?: number;
  skipped: number;
}

async function gather(tabId: number, refs: ScriptRef[], docs: InlineDocs, filter: (r: ScriptRef) => boolean, mctx: MaskContext): Promise<Gathered> {
  const sources: Source[] = [];
  const unavailable: string[] = [];
  let size = 0;
  let skipped = 0;
  for (const ref of refs.filter(filter)) {
    if (size >= SOURCE_LIMITS.totalChars) {
      skipped++;
      continue;
    }
    try {
      const text = await textOf(tabId, ref, docs);
      size += text.length;
      sources.push({ id: ref.id, url: ref.shownUrl, text, ...(ref.inline ? { inline: true } : {}), ...(policyFor(ref.url, mctx).raw ? { raw: true } : {}) });
    } catch {
      unavailable.push(`[${ref.id}] ${ref.shownUrl} (its text was not available from the browser)`);
    }
  }
  return { sources, unavailable, skipped, ...(skipped ? { cappedAt: SOURCE_LIMITS.totalChars } : {}) };
}

async function tabUrlAllowed(ctx: ToolContext): Promise<{ url: string } | ToolOutput> {
  const url = (await ctx.browser.tab().catch(() => undefined))?.url ?? '';
  if (!/^https?:/.test(url)) return { text: `Scripts can be read on http and https pages only; this tab shows ${url ? shownAddress(url, maskContextOf(ctx)) : 'no page'}.`, error: true };
  const refused = ctx.sites ? siteRefusal(url, ctx.sites) : undefined;
  return refused ? { text: `Not read: ${refused}`, error: true } : { url };
}

export async function searchSourcesTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const parsed = readSourceSearchArgs(args);
  if ('error' in parsed) return { text: parsed.error, error: true };
  const tab = await tabUrlAllowed(ctx);
  if ('text' in tab) return tab;
  const tabId = ctx.browser.tabId;
  try {
    const { refs, notes, docs } = await scriptRefs(tabId, ctx);
    remember(callerKey(ctx), refs);
    const wanted = (r: ScriptRef) => (!parsed.urlFilter || r.shownUrl.toLowerCase().includes(parsed.urlFilter)) && (parsed.includeInline || !r.inline);
    // Each script's secrets are shown as they are only when that script's own site is opened up.
    const got = await gather(tabId, refs, docs, wanted, maskContextOf(ctx));
    const result = await runSourceSearch(got.sources, parsed, false);
    if ('error' in result) return { text: result.error, error: true };
    const typed = typedSecretMask(ctx) ?? ((s: string) => s);
    // Typed and vault secrets are hidden in every result, scripts of opened-up sites included.
    return { text: typed(sourceSearchText(result, { unavailable: [...got.unavailable, ...notes], cappedAt: got.cappedAt, skipped: got.skipped, scripts: got.sources.length })) };
  } catch (e) {
    return { text: `The page's scripts could not be read: ${e instanceof Error ? e.message : String(e)}. Reload the page and try again.`, error: true };
  }
}

const lineArg = (v: unknown, dflt: number) => Math.max(1, Math.floor(Number(v) || dflt));
const spanArg = (v: unknown) => Math.min(GET_SOURCE_LINES.max, Math.max(0, Math.floor(v === undefined ? GET_SOURCE_LINES.default : Number(v) || 0)));

async function findRef(args: Record<string, unknown>, ctx: ToolContext): Promise<ScriptRef | string> {
  const id = typeof args.script === 'string' ? args.script.trim().replace(/^\[|\]$/g, '') : '';
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  if (!id && !url) return 'get_source needs script (an id like s3 from search_sources) or url.';
  const remembered = lastScripts.get(callerKey(ctx));
  if (id) return remembered?.find((r) => r.id === id) ?? `No script "${id}" from the latest search_sources in this tab. Call search_sources again, then use an id from its result.`;
  // Matched on the address as shown only: a guessed full address must not confirm a hidden part of it.
  const fromSearch = remembered?.find((r) => r.shownUrl === url);
  if (fromSearch) return fromSearch;
  const { refs } = await scriptRefs(ctx.browser.tabId, ctx);
  return refs.find((r) => r.shownUrl === url) ?? `The page has no loaded script at that address. Use an address or id from search_sources.`;
}

export async function getSourceTool(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  const tab = await tabUrlAllowed(ctx);
  if ('text' in tab) return tab;
  try {
    const ref = await findRef(args, ctx);
    if (typeof ref === 'string') return { text: ref, error: true };
    const text = await textOf(ctx.browser.tabId, ref);
    const raw = policyFor(ref.url, maskContextOf(ctx)).raw;
    const stretch = sourceExcerpt(text, { line: lineArg(args.line, 1), column: lineArg(args.column, 1), before: spanArg(args.before), after: spanArg(args.after) }, raw);
    const typed = typedSecretMask(ctx) ?? ((s: string) => s);
    return { text: typed(`[${ref.id}] ${ref.shownUrl}\n${stretch}`) };
  } catch (e) {
    return { text: `The script could not be read: ${e instanceof Error ? e.message : String(e)}. Call search_sources again; the page may have navigated.`, error: true };
  }
}
