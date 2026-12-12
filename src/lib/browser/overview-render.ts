/**
 * screenshot overview: puts the captured page (one piece, or one per part when it had to be
 * scrolled) on one small canvas and draws a numbered band per part. Runs in the side panel.
 */
import { drawLabel, toDataUrl } from '../read/sheet-render';
import type { Band } from './shot-plan';

/** A captured JPEG (base64) and where its top goes on the overview, in overview pixels. */
export interface OverviewPiece {
  data: string;
  y: number;
  height: number;
}

const BAND_LINE = 'rgba(220,0,0,0.85)';
const LABEL_MIN_PX = 10;
const LABEL_MAX_PX = 18;

async function bitmapOf(base64: string): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
}

export async function renderOverview(pieces: readonly OverviewPiece[], size: { width: number; height: number }, bands: readonly Band[]): Promise<string> {
  const canvas = new OffscreenCanvas(size.width, size.height);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('The browser could not create a canvas to draw the overview on.');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size.width, size.height);
  for (const p of pieces) {
    const bmp = await bitmapOf(p.data);
    try {
      g.drawImage(bmp, 0, p.y, size.width, p.height);
    } finally {
      bmp.close();
    }
  }
  const fontPx = Math.max(LABEL_MIN_PX, Math.min(LABEL_MAX_PX, Math.round(size.width / 8)));
  for (const b of bands) {
    if (b.n > 1) {
      g.fillStyle = BAND_LINE;
      g.fillRect(0, b.y - 1, size.width, 2);
    }
    drawLabel(g, String(b.n), 0, b.y, fontPx);
  }
  return toDataUrl(canvas);
}
