/**
 * The read bundle: load_all (an action, run inside executeTool's action flow), get_page_text's
 * collected-text source, search_text, list_images and view_images. Every text here is masked by the
 * caller's `mask` before it is cut, and once more by executeTool on the way out.
 */
import type { BrowserController } from '../browser/actions';
import { debuggerManager } from '../browser/debugger';
import { networkLog } from '../browser/network';
import type { SitePolicy } from './sites';
import { addedPreview, collectedText, emptyCollected, loadAllSummary, mergeText } from '../read/collect';
import { buildImageList, displayUrl, formatImageList } from '../read/images';
import { listImagesArgs, loadAllArgs, searchArgs, VIEW_IMAGES, viewImageIds, type LoadAllArgs } from '../read/limits';
import { loadAll } from '../read/load-all';
import { formatSearch } from '../read/search';
import { runSearch } from '../read/search-run';
import { loadImageBytes, type ImageSourceDeps } from '../read/image-source';
import { chromeNetWatch } from '../web/guarded-fetch';
import { CaptchaWithheld } from '../read/captcha';
import { renderSheet } from '../read/sheet-render';
import { currentReadState, hasReadState, rememberCollected, rememberImages, type ReadClient } from '../read/store';
import { sliceChars, textOffset } from '../read/text-range';
import type { Step } from './steps';
import { StoppedByUser } from './stopped';
import type { ToolOutput } from './tools';

type Mask = (s: string) => string;
const same: Mask = (s) => s;

/** Characters of page text per get_page_text call. */
export const PAGE_TEXT_CHARS = 12000;

export interface ReadableText {
  text: string;
  /** The text is the one load_all collected, because it is longer than the live page text. */
  collected: boolean;
}

/** The text get_page_text and search_text read: the live page text, or load_all's collection when that is longer. Masked. */
export async function readableText(b: BrowserController, mask: Mask = same, sites?: SitePolicy, client?: ReadClient): Promise<ReadableText> {
  const live = (await b.fullText(0, -1, mask, sites)).text;
  const kept = (await currentReadState(b, client))?.collected;
  if (!kept) return { text: live, collected: false };
  const collected = mask(kept);
  return collected.length > live.length ? { text: collected, collected: true } : { text: live, collected: false };
}

const COLLECTED_NOTE = 'Note: this is the text load_all collected while scrolling (it keeps rows the page removed since), joined where each scroll step overlapped the last; repeated lines on the page are kept.';

export async function pageTextTool(b: BrowserController, args: Record<string, unknown>, mask?: Mask, sites?: SitePolicy, client?: ReadClient): Promise<ToolOutput> {
  const offset = textOffset(args.offset);
  // Without a load_all by this client on this tab, the page text is read as it always was.
  if (!hasReadState(b.tabId, client)) {
    const r = await b.fullText(offset, PAGE_TEXT_CHARS, mask, sites);
    return { text: pageTextResult(r.start ?? offset, r.text, r.total, false) };
  }
  const src = await readableText(b, mask, sites, client);
  const part = sliceChars(src.text, offset, offset + PAGE_TEXT_CHARS);
  return { text: pageTextResult(part.start, part.text, src.text.length, src.collected) };
}

function pageTextResult(offset: number, text: string, total: number, collected: boolean): string {
  const end = offset + text.length;
  return `Page text (${offset}-${end} of ${total} chars${end < total ? `; call again with offset=${end} for more` : ''}):${collected ? `\n${COLLECTED_NOTE}` : ''}\n${text}`;
}

export async function searchTextTool(b: BrowserController, args: Record<string, unknown>, mask?: Mask, sites?: SitePolicy, client?: ReadClient): Promise<ToolOutput> {
  const a = searchArgs(args);
  if (!a.query.trim()) return { text: 'search_text needs a non-empty query.', error: true };
  const src = await readableText(b, mask, sites, client);
  const r = await runSearch(src.text, a);
  if ('error' in r) return { text: r.error, error: true };
  return { text: formatSearch(r, a, { collected: src.collected, chars: src.text.length }) };
}

/** load_all inside executeTool's action flow: the message for the result and the step to record. */
export interface LoadAllActionContext {
  actionId: number;
  mask?: Mask;
  signal?: AbortSignal;
  sites?: SitePolicy;
  /** Whose read state the collected text goes to (see ReadClient). */
  client?: ReadClient;
}

/** The recorded step of a load_all run: only arguments that differ from the defaults are kept. */
export function loadAllStep(a: LoadAllArgs): Step {
  return { action: 'load_all', amount: a.maxRounds, seconds: a.maxSeconds, ...(a.direction === 'up' ? { value: 'up' } : {}), ...(a.fromTop ? { fromTop: true } : {}) };
}

export async function loadAllAction(b: BrowserController, args: Record<string, unknown>, ctx: LoadAllActionContext): Promise<{ msg: string; step: Step }> {
  const { actionId, mask = same, signal, sites, client } = ctx;
  const a = loadAllArgs(args);
  const run = await loadAll(b, a, signal, sites);
  const navigated = run.reason === 'page navigated';
  const text = collectedText(run.collected);
  // Kept at the address the run ended on: a feed may have moved it with pushState while scrolling.
  const endUrl = (await b.tab().catch(() => undefined))?.url ?? run.mark.url;
  if (!navigated) rememberCollected(b.tabId, { ...run.mark, url: endUrl }, text, client);
  if (run.reason === 'stopped') throw new StoppedByUser(`Stopped by the user while load_all was scrolling, after ${run.rounds} round${run.rounds === 1 ? '' : 's'}; the text collected so far is kept for get_page_text and search_text.`);
  const msg = loadAllSummary({
    rounds: run.rounds,
    reason: run.reason,
    heightBefore: run.heightBefore,
    heightAfter: run.heightAfter,
    charsBefore: mask(run.textBefore).length,
    charsAfter: mask(run.textAfter).length,
    collectedChars: mask(text).length,
    requests: networkLog.entries.filter((e) => e.actionId === actionId && e.tabId === b.tabId).length,
    // Masked line by line before the preview is cut, so no part of a secret is left at the cut.
    added: addedPreview(mask(run.textBefore), mergeText(emptyCollected(), mask(text))),
    scroller: run.scroller,
    direction: run.direction,
    startTop: run.startTop,
    startRowsDropped: run.startRowsDropped,
  });
  return { msg, step: loadAllStep(a) };
}

export async function listImagesTool(b: BrowserController, args: Record<string, unknown>, mask: Mask = same, client?: ReadClient): Promise<ToolOutput> {
  const a = listImagesArgs(args);
  const found = await b.collectImages(a.minSize);
  const list = buildImageList(found.images, a);
  rememberImages(b.tabId, { url: found.url, token: found.token }, list.items, client);
  return { text: formatImageList(list, a, mask) };
}

export interface ViewImagesContext {
  vision: boolean;
  sites?: SitePolicy;
  mask?: Mask;
  signal?: AbortSignal;
  /** Where the bytes come from; the tab's recorded responses, its frames' resources, and fetch by default. */
  deps?: ImageSourceDeps;
  /** Whose image ids to read (see ReadClient). */
  client?: ReadClient;
}

/** Why no picture of this page may be given now (see BrowserController.assertPicturesAllowed), or undefined. */
async function picturesWithheld(b: BrowserController): Promise<string | undefined> {
  if (typeof b.assertPicturesAllowed !== 'function') return undefined;
  try {
    await b.assertPicturesAllowed();
    return undefined;
  } catch (e) {
    return e instanceof CaptchaWithheld ? e.message : new CaptchaWithheld().message;
  }
}

function defaultImageDeps(): ImageSourceDeps {
  return { entries: networkLog.entries, send: (tabId, method, params) => debuggerManager.send(tabId, method, params), fetch: (...a) => fetch(...a), watch: chromeNetWatch() };
}

export async function viewImagesTool(b: BrowserController, args: Record<string, unknown>, ctx: ViewImagesContext): Promise<ToolOutput> {
  const { vision, sites, signal, mask = same } = ctx;
  if (!vision) return { text: 'view_images needs a model with vision turned on.', error: true };
  const asked = viewImageIds(args.ids);
  if (!asked.length) return { text: 'view_images needs ids from the latest list_images, e.g. ["i1", "i2"].', error: true };
  const ids = asked.slice(0, VIEW_IMAGES.idsMax);
  const table = (await currentReadState(b, ctx.client))?.images;
  if (!table) return { text: 'No image list for this page: call list_images first (its ids last until the next list_images call or navigation).', error: true };
  const byId = new Map(table.map((i) => [i.id, i]));
  const known = ids.filter((id) => byId.has(id));
  const unknown = ids.filter((id) => !byId.has(id));
  if (!known.length) return { text: `None of ${ids.join(', ')} is in the latest list_images result (ids i1–i${table.length}). Call list_images again if the page changed.`, error: true };
  // While a CAPTCHA is shown no picture goes to the model: its image may be one of these.
  const withheld = await picturesWithheld(b);
  if (withheld) return { text: withheld, error: true };
  const tabUrl = (await b.tab()).url ?? '';
  const deps = ctx.deps ?? defaultImageDeps();
  const sheet = await renderSheet(
    known.map((id) => ({ id, url: byId.get(id)!.url })),
    (url) => loadImageBytes(url, { tabId: b.tabId, tabUrl, sites, signal }, deps),
    signal,
  );
  const lines = known.map((id) => `${id} → ${displayUrl(byId.get(id)!.url, mask)}${sheet.failed.has(id) ? ` (not loaded: ${mask(sheet.failed.get(id)!)})` : ''}`);
  const notes = [
    unknown.length ? `Not in the latest list_images result, left out: ${unknown.join(', ')}.` : '',
    asked.length > ids.length ? `Only the first ${VIEW_IMAGES.idsMax} ids are shown; ask for the rest in another call.` : '',
  ].filter(Boolean);
  const head = `Contact sheet attached: ${known.length} image${known.length === 1 ? '' : 's'} in a ${sheet.layout.cols}×${sheet.layout.rows} grid of ${sheet.layout.cell} px cells, each id drawn at its cell's top left.`;
  return { text: [head, ...lines, ...notes].join('\n'), images: [sheet.dataUrl] };
}
