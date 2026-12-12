/**
 * screenshot overview: puts the captured page (one piece, or one per part when it had to be
 * scrolled) on one small canvas, band by band in columns, and numbers each band with its part.
 * Runs in the side panel.
 */
import { drawLabel, toDataUrl } from '../read/sheet-render';
import type { Placement } from './shot-plan';

/** A captured JPEG (base64) and the stretch of the page it shows, in CSS px. */
export interface OverviewPiece {
  data: string;
  top: number;
  height: number;
}

const BAND_LINE = 'rgba(220,0,0,0.85)';
const LABEL_MIN_PX = 10;
const LABEL_MAX_PX = 18;

async function bitmapOf(base64: string): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
}

const COLUMN_GAP_FILL = '#888';

/** Draws the bands that lie in one piece: the piece's rows for each band, scaled into its place. */
function drawPiece(g: OffscreenCanvasRenderingContext2D, bmp: ImageBitmap, piece: OverviewPiece, placed: readonly Placement[]): void {
  const perPx = bmp.height / Math.max(1, piece.height);
  for (const p of placed) {
    if (p.top < piece.top || p.top >= piece.top + piece.height) continue;
    const sy = (p.top - piece.top) * perPx;
    const sh = Math.max(1, Math.min(p.height * perPx, bmp.height - sy));
    g.drawImage(bmp, 0, sy, bmp.width, sh, p.x, p.y, p.width, p.drawHeight);
  }
}

export async function renderOverview(pieces: readonly OverviewPiece[], size: { width: number; height: number }, placed: readonly Placement[]): Promise<string> {
  const canvas = new OffscreenCanvas(size.width, size.height);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('The browser could not create a canvas to draw the overview on.');
  g.fillStyle = COLUMN_GAP_FILL;
  g.fillRect(0, 0, size.width, size.height);
  for (const piece of pieces) {
    const bmp = await bitmapOf(piece.data);
    try {
      drawPiece(g, bmp, piece, placed);
    } finally {
      bmp.close();
    }
  }
  const bandWidth = placed[0]?.width ?? size.width;
  const fontPx = Math.max(LABEL_MIN_PX, Math.min(LABEL_MAX_PX, Math.round(bandWidth / 8)));
  for (const p of placed) {
    if (p.y > 0) {
      g.fillStyle = BAND_LINE;
      g.fillRect(p.x, p.y - 1, p.width, 2);
    }
    drawLabel(g, String(p.n), p.x, p.y, fontPx);
  }
  return toDataUrl(canvas);
}
