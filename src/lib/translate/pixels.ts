// Getting image pixels in the service worker: downloading cross-origin images
// (with the page as Referer, since comic CDNs often refuse other requests),
// cutting out a piece, scaling it for the model, and screen captures.
import { withIndicatorsHidden } from '../activity/activity';
import { fitScale, type Region } from './tiles';
import { chromeNetWatch, guardedFetch } from '../web/guarded-fetch';

export interface Piece {
  dataUrl: string;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

const bitmaps = new Map<string, { bmp: ImageBitmap; at: number; fetchedAt: number }>();

let ruleSeq = 0;

/** Runs fn with a session rule that sends pageUrl as Referer on this extension's requests to url's host. */
async function withReferer<T>(url: string, pageUrl: string | undefined, fn: () => Promise<T>): Promise<T> {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    return fn();
  }
  if (!pageUrl || !host || !chrome.declarativeNetRequest?.updateSessionRules) return fn();
  const id = 5000 + (ruleSeq++ % 4000);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [
        {
          id,
          priority: 2,
          action: {
            type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
            requestHeaders: [{ header: 'referer', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: pageUrl }],
          },
          condition: {
            requestDomains: [host],
            initiatorDomains: [chrome.runtime.id],
            resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST, chrome.declarativeNetRequest.ResourceType.OTHER],
          },
        },
      ],
    });
  } catch {
    return fn();
  }
  try {
    return await fn();
  } finally {
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
  }
}

/** A kept download is used again only this long after it was made; later the server is asked again. */
const BITMAP_TTL_MS = 60_000;

/**
 * Downloads and decodes an image; the last few are kept for the pieces of the same webtoon.
 * Only pieces of the same image load can reuse a decoded bitmap. `size` is the natural size
 * on the page, used to detect a stale HTTP-cached response.
 */
export async function fetchBitmap(url: string, pageUrl?: string, size?: [number, number], imageId?: string): Promise<ImageBitmap> {
  const fits = (bmp: ImageBitmap) => !size || !size[0] || !size[1] || (bmp.width === size[0] && bmp.height === size[1]);
  const key = JSON.stringify([url, imageId]);
  const hit = imageId && bitmaps.get(key);
  if (hit && Date.now() - hit.fetchedAt < BITMAP_TTL_MS && fits(hit.bmp)) {
    hit.at = Date.now();
    return hit.bmp;
  }
  // The page chose the address: no private-network host of another page, redirects checked hop by hop.
  const guard = { pageUrl: pageUrl ?? '' };
  const deps = { fetch: (...a: Parameters<typeof fetch>) => fetch(...a), watch: chromeNetWatch() };
  const download = (cache: RequestCache) =>
    withReferer(url, pageUrl, async () => {
      const res = await guardedFetch(url, { credentials: 'include', cache }, guard, deps);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return createImageBitmap(await res.blob());
    });
  // no-cache: the HTTP cache may answer, but only after the server says the picture is unchanged.
  let bmp = await download('no-cache');
  if (!fits(bmp)) {
    bmp.close();
    bmp = await download('reload');
  }
  const previous = bitmaps.get(key);
  if (previous) {
    // Another piece of the same image may still be cutting from it.
    setTimeout(() => previous.bmp.close(), 5000);
  }
  bitmaps.set(key, { bmp, at: Date.now(), fetchedAt: Date.now() });
  if (bitmaps.size > 4) {
    const oldest = [...bitmaps.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    oldest[1].bmp.close();
    bitmaps.delete(oldest[0]);
  }
  return bmp;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return `data:${blob.type || 'image/jpeg'};base64,${btoa(bin)}`;
}

/** Cuts a pixel rectangle out of a bitmap, scaled so its long side is at most maxSide. */
export async function cropPixels(src: ImageBitmap, sx: number, sy: number, sw: number, sh: number, maxSide: number): Promise<Piece> {
  sx = Math.max(0, Math.floor(sx));
  sy = Math.max(0, Math.floor(sy));
  sw = Math.max(1, Math.min(src.width - sx, Math.round(sw)));
  sh = Math.max(1, Math.min(src.height - sy, Math.round(sh)));
  const scale = fitScale(sw, sh, maxSide);
  const width = Math.max(1, Math.round(sw * scale));
  const height = Math.max(1, Math.round(sh * scale));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  // Transparent PNGs (stickers, scans) read better on white.
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, width, height);
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const dataUrl = await blobToDataUrl(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 }));
  return { dataUrl, width, height, rgba };
}

export async function cropRegion(src: ImageBitmap, r: Region, maxSide: number): Promise<Piece> {
  return cropPixels(src, r.x0 * src.width, r.y0 * src.height, (r.x1 - r.x0) * src.width, (r.y1 - r.y0) * src.height, maxSide);
}

/** Pixels of an image the content script already cut out. */
export async function pieceFromDataUrl(dataUrl: string, maxSide: number): Promise<Piece> {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try {
    const piece = await cropPixels(bmp, 0, 0, bmp.width, bmp.height, maxSide);
    // Keep the sender's encoding when it already fits.
    return bmp.width <= maxSide && bmp.height <= maxSide ? { ...piece, dataUrl } : piece;
  } finally {
    bmp.close();
  }
}

let lastCapture = 0;

/** The tab whose image was to be captured is no longer the one on screen. */
export class TabNotShownError extends Error {}

/**
 * Captures the visible tab and cuts out rect (CSS px of the viewport). Chrome
 * allows about two captures a second, so calls are spaced out.
 */
export async function captureRect(
  windowId: number,
  rect: { x: number; y: number; width: number; height: number },
  viewportWidth: number,
  maxSide: number,
  /** Whether the tab to capture is still the one on screen; checked right before and after the capture. */
  stillShown?: () => Promise<boolean>,
): Promise<Piece> {
  const wait = lastCapture + 600 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCapture = Date.now();
  // captureVisibleTab takes whatever tab is active in the window: if the user switched tabs
  // while we waited, it would be another page.
  if (stillShown && !(await stillShown())) throw new TabNotShownError();
  // The AI's border and chip, if it works in this tab, are not part of the page.
  const [shown] = await Promise.resolve()
    .then(() => chrome.tabs.query({ active: true, windowId }))
    .catch(() => [] as chrome.tabs.Tab[]);
  const capture = () => chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  const shot = shown?.id != null ? await withIndicatorsHidden(shown.id, capture) : await capture();
  if (stillShown && !(await stillShown())) throw new TabNotShownError();
  const bmp = await createImageBitmap(await (await fetch(shot)).blob());
  try {
    const scale = bmp.width / Math.max(1, viewportWidth);
    return await cropPixels(bmp, rect.x * scale, rect.y * scale, rect.width * scale, rect.height * scale, maxSide);
  } finally {
    bmp.close();
  }
}
