/**
 * view_images: draws the images list_images found as one numbered contact sheet.
 * Runs in the side panel. The bytes come from `load` (image-source.ts decides where from); images are
 * decoded and drawn one at a time, so only one decoded bitmap is held at once.
 */
import { pixelRefusal, SIZE_HEADER_BYTES } from './image-size';
import { cellOrigin, fitInCell, sheetLayout, type SheetLayout } from './sheet';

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

/** A drawable image; SVG, which createImageBitmap refuses, goes through an <img>. */
async function decode(blob: Blob): Promise<CanvasImageSource & { width: number; height: number }> {
  // Before any decoding: a small file can declare a bitmap of gigabytes.
  const refused = pixelRefusal(new Uint8Array(await blob.slice(0, SIZE_HEADER_BYTES).arrayBuffer()));
  if (refused) throw new Error(refused);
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

/** A white label on a dark box at (x, y); also used for the screenshot overview's band numbers. */
export function drawLabel(g: OffscreenCanvasRenderingContext2D, text: string, x: number, y: number, fontPx = LABEL_FONT_PX): void {
  g.font = `bold ${fontPx}px sans-serif`;
  const w = g.measureText(text).width + 10;
  g.fillStyle = 'rgba(0,0,0,0.75)';
  g.fillRect(x + 2, y + 2, w, fontPx + 8);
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

export async function toDataUrl(canvas: OffscreenCanvas): Promise<string> {
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(bin)}`;
}

/** Gets an image's bytes, or throws with the reason the cell shows in the text. */
export type ImageLoader = (url: string) => Promise<Blob>;

function stopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Stopped before the images were drawn.');
}

export async function renderSheet(images: readonly SheetImage[], load: ImageLoader, signal?: AbortSignal): Promise<SheetResult> {
  stopped(signal);
  const layout = sheetLayout(images.length);
  const canvas = new OffscreenCanvas(layout.width, layout.height);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('The browser could not create a canvas to draw the images on.');
  g.fillStyle = SHEET_BACKGROUND;
  g.fillRect(0, 0, layout.width, layout.height);
  const failed = new Map<string, string>();
  for (const [i, img] of images.entries()) {
    stopped(signal);
    const { x, y } = cellOrigin(i, layout);
    const bmp = await load(img.url)
      .then(decode)
      .catch((e: unknown) => {
        failed.set(img.id, e instanceof Error ? e.message : String(e));
        return undefined;
      });
    if (bmp) {
      const fit = fitInCell(bmp.width, bmp.height, layout.cell);
      g.drawImage(bmp, x + fit.x, y + fit.y, fit.w, fit.h);
      if ('close' in bmp && typeof bmp.close === 'function') bmp.close();
    } else drawPlaceholder(g, x, y, layout.cell);
    g.strokeStyle = CELL_BORDER;
    g.strokeRect(x + 0.5, y + 0.5, layout.cell - 1, layout.cell - 1);
    drawLabel(g, img.id, x, y);
  }
  stopped(signal);
  return { dataUrl: await toDataUrl(canvas), layout, failed };
}
