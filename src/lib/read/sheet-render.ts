/**
 * view_images: fetches the images list_images found and draws them as one numbered contact sheet.
 * Runs in the side panel. Only URLs from the page's own image table reach here.
 */
import { cellOrigin, fitInCell, sheetLayout, type SheetLayout } from './sheet';

/** Bytes read per image at most; a larger one gets a placeholder cell. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const JPEG_QUALITY = 0.8;
const LABEL_FONT_PX = 18;
/** Grey around the images, so a white image's edges and the cell borders stay visible. */
const SHEET_BACKGROUND = '#e4e4e4';
const CELL_BORDER = '#888';

export interface SheetImage {
  id: string;
  url: string;
}

export interface SheetResult {
  dataUrl: string;
  layout: SheetLayout;
  /** Why each image that could not be drawn failed, by id. */
  failed: Map<string, string>;
}

/** The body of a response, read up to `max` bytes; larger bodies are refused without reading the rest. */
async function readCapped(res: Response, max: number): Promise<Blob> {
  const declared = Number(res.headers.get('content-length'));
  if (declared > max) throw new Error(`larger than ${max / 1024 / 1024} MB`);
  if (!res.body) return res.blob();
  const reader = res.body.getReader();
  const parts: BlobPart[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`larger than ${max / 1024 / 1024} MB`);
    }
    parts.push(value);
  }
  return new Blob(parts, { type: res.headers.get('content-type') ?? '' });
}

async function fetchImage(url: string, signal?: AbortSignal): Promise<Blob> {
  if (/^blob:/i.test(url)) throw new Error('a blob: URL can only be read inside the page');
  if (!/^(https?|data):/i.test(url)) throw new Error('not an http(s) or data: URL');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const stop = () => ctrl.abort();
  signal?.addEventListener('abort', stop);
  try {
    // With the user's cookies, like the page's own request for the image: private photos need them.
    const res = await fetch(url, { signal: ctrl.signal, credentials: 'include', redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await readCapped(res, MAX_IMAGE_BYTES);
  } catch (e) {
    if (ctrl.signal.aborted && !signal?.aborted) throw new Error(`no answer within ${FETCH_TIMEOUT_MS / 1000} s`);
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** A drawable image; SVG, which createImageBitmap refuses, goes through an <img>. */
async function decode(blob: Blob): Promise<CanvasImageSource & { width: number; height: number }> {
  try {
    return await createImageBitmap(blob);
  } catch {
    if (typeof document === 'undefined') throw new Error('not a decodable image');
    const src = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = src;
      await img.decode();
      return Object.assign(img, { width: img.naturalWidth, height: img.naturalHeight });
    } catch {
      throw new Error('not a decodable image');
    } finally {
      URL.revokeObjectURL(src);
    }
  }
}

function drawLabel(g: OffscreenCanvasRenderingContext2D, text: string, x: number, y: number): void {
  g.font = `bold ${LABEL_FONT_PX}px sans-serif`;
  const w = g.measureText(text).width + 10;
  g.fillStyle = 'rgba(0,0,0,0.75)';
  g.fillRect(x + 2, y + 2, w, LABEL_FONT_PX + 8);
  g.fillStyle = '#fff';
  g.textBaseline = 'top';
  g.fillText(text, x + 7, y + 6);
}

function drawPlaceholder(g: OffscreenCanvasRenderingContext2D, x: number, y: number, cell: number): void {
  g.fillStyle = '#d0d0d0';
  g.fillRect(x + 1, y + 1, cell - 2, cell - 2);
  g.strokeStyle = '#999';
  g.beginPath();
  g.moveTo(x + 1, y + 1);
  g.lineTo(x + cell - 1, y + cell - 1);
  g.moveTo(x + cell - 1, y + 1);
  g.lineTo(x + 1, y + cell - 1);
  g.stroke();
  g.fillStyle = '#333';
  g.font = `${LABEL_FONT_PX}px sans-serif`;
  g.textBaseline = 'middle';
  g.fillText('not loaded', x + cell / 2 - 45, y + cell / 2);
}

async function toDataUrl(canvas: OffscreenCanvas): Promise<string> {
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

export async function renderSheet(images: readonly SheetImage[], signal?: AbortSignal): Promise<SheetResult> {
  const layout = sheetLayout(images.length);
  const canvas = new OffscreenCanvas(layout.width, layout.height);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('The browser could not create a canvas to draw the images on.');
  g.fillStyle = SHEET_BACKGROUND;
  g.fillRect(0, 0, layout.width, layout.height);
  const failed = new Map<string, string>();
  const decoded = await Promise.all(
    images.map((img) =>
      fetchImage(img.url, signal)
        .then(decode)
        .catch((e: unknown) => {
          failed.set(img.id, e instanceof Error ? e.message : String(e));
          return undefined;
        }),
    ),
  );
  decoded.forEach((bmp, i) => {
    const { x, y } = cellOrigin(i, layout);
    if (bmp) {
      const fit = fitInCell(bmp.width, bmp.height, layout.cell);
      g.drawImage(bmp, x + fit.x, y + fit.y, fit.w, fit.h);
      if ('close' in bmp && typeof bmp.close === 'function') bmp.close();
    } else drawPlaceholder(g, x, y, layout.cell);
    g.strokeStyle = CELL_BORDER;
    g.strokeRect(x + 0.5, y + 0.5, layout.cell - 1, layout.cell - 1);
    drawLabel(g, images[i].id, x, y);
  });
  return { dataUrl: await toDataUrl(canvas), layout, failed };
}
