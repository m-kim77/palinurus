/**
 * Paints a hidden-fields summary layout (hidden-summary-layout.ts) on an OffscreenCanvas and encodes
 * it. The numbered outline is drawn here, on the canvas: the page itself is never marked for it.
 * Runs in the side panel.
 */
import { MAX_CAPTURE_BYTES } from '../files/captures';
import { PAGE_TEXT_PAD, TEXT_LINE_HEIGHT, type Measure, type RowLayout, type SummaryLayout, type TextFont } from './hidden-summary-layout';

const FONTS: Record<TextFont, string> = {
  title: 'bold 20px sans-serif',
  body: '14px sans-serif',
  bold: 'bold 13px sans-serif',
  mono: '12px ui-monospace, Menlo, monospace',
};
const BACKGROUND = '#ffffff';
const HEADER_RULE = '#cccccc';
const INK = '#111111';
const CROP_BACKDROP = '#e4e4e4';
const CROP_BORDER = '#888888';
const PAGE_TEXT_FILL = '#ececec';
const PAGE_TEXT_INK = '#333333';
const MARK_PINK = '#ff2d95';
const BADGE_HEIGHT = 22;
const BADGE_MIN_WIDTH = 22;
const PNG_MIME = 'image/png';
const JPEG_FALLBACK_QUALITY = 0.85;

/** Measures text in the fonts the picture is drawn in. */
export function canvasMeasure(): Measure {
  const g = new OffscreenCanvas(1, 1).getContext('2d');
  if (!g) throw new Error('The browser could not create a canvas to measure text on.');
  return (text, font) => {
    g.font = FONTS[font];
    return g.measureText(text).width;
  };
}

function drawHeader(g: OffscreenCanvasRenderingContext2D, layout: SummaryLayout): void {
  g.textBaseline = 'top';
  g.fillStyle = INK;
  for (const line of layout.header.lines) {
    g.font = FONTS[line.font];
    g.fillText(line.text, 16, line.y);
  }
  g.fillStyle = HEADER_RULE;
  g.fillRect(16, layout.header.height - 6, layout.width - 32, 1);
}

/** The pink outline with white and black rings and a number badge, like the one "Show on page" draws on the page. */
function drawMarker(g: OffscreenCanvasRenderingContext2D, row: RowLayout): void {
  const m = row.marker;
  if (!m) return;
  g.lineWidth = 2;
  g.strokeStyle = '#111111';
  g.strokeRect(m.left - 3, m.top - 3, m.width + 6, m.height + 6);
  g.strokeStyle = '#ffffff';
  g.strokeRect(m.left - 1, m.top - 1, m.width + 2, m.height + 2);
  g.lineWidth = 3;
  g.strokeStyle = MARK_PINK;
  g.strokeRect(m.left + 1.5, m.top + 1.5, m.width - 3, m.height - 3);
  g.font = FONTS.bold;
  const label = String(row.n);
  const width = Math.max(BADGE_MIN_WIDTH, g.measureText(label).width + 10);
  const x = m.left;
  const y = Math.max(row.box.top, m.top - BADGE_HEIGHT - 2);
  g.fillStyle = MARK_PINK;
  g.fillRect(x, y, width, BADGE_HEIGHT);
  g.strokeStyle = '#ffffff';
  g.lineWidth = 2;
  g.strokeRect(x, y, width, BADGE_HEIGHT);
  g.fillStyle = '#ffffff';
  g.textBaseline = 'middle';
  g.fillText(label, x + 5, y + BADGE_HEIGHT / 2);
  g.textBaseline = 'top';
}

function drawCropOrNote(g: OffscreenCanvasRenderingContext2D, row: RowLayout, bitmap: ImageBitmap | undefined): void {
  const { box, crop } = row;
  g.fillStyle = CROP_BACKDROP;
  g.fillRect(box.left, box.top, box.width, box.height);
  g.save();
  g.beginPath();
  g.rect(box.left, box.top, box.width, box.height);
  g.clip();
  if (bitmap) g.drawImage(bitmap, box.left, box.top, crop.width, crop.height);
  g.restore();
  g.strokeStyle = CROP_BORDER;
  g.lineWidth = 1;
  g.strokeRect(box.left + 0.5, box.top + 0.5, box.width - 1, box.height - 1);
  const note = !bitmap ? 'The page could not be captured here · 이 부분은 캡처하지 못했습니다' : row.outside ? 'Lies outside the page · 페이지 밖에 있음' : '';
  if (!note) return;
  g.font = FONTS.body;
  g.fillStyle = PAGE_TEXT_INK;
  g.fillText(note, box.left + 10, box.top + box.height / 2 - 8);
}

function drawRowText(g: OffscreenCanvasRenderingContext2D, row: RowLayout): void {
  for (const line of row.lines) {
    if (line.own) {
      g.font = FONTS.bold;
      g.fillStyle = INK;
      g.fillText(line.own, line.x, line.y + 2);
    }
    if (line.page === undefined) continue;
    const x = line.x + (line.ownWidth ?? 0);
    g.font = FONTS.mono;
    const width = g.measureText(line.page).width + 2 * PAGE_TEXT_PAD;
    g.fillStyle = PAGE_TEXT_FILL;
    g.fillRect(x - PAGE_TEXT_PAD, line.y, width, TEXT_LINE_HEIGHT - 2);
    g.fillStyle = PAGE_TEXT_INK;
    g.fillText(line.page, x, line.y + 2);
  }
}

async function bitmapOf(base64: string | undefined): Promise<ImageBitmap | undefined> {
  if (!base64) return undefined;
  try {
    const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
    return await createImageBitmap(new Blob([bytes], { type: PNG_MIME }));
  } catch {
    return undefined;
  }
}

async function toDataUrl(canvas: OffscreenCanvas): Promise<string> {
  let blob = await canvas.convertToBlob({ type: PNG_MIME });
  // A page photo-heavy enough to pass the capture size limit as PNG goes out as JPEG instead.
  if (blob.size > MAX_CAPTURE_BYTES) blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_FALLBACK_QUALITY });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type || PNG_MIME};base64,${btoa(bin)}`;
}

/**
 * The picture as a data URL. `crops[i]` is the capture (base64 PNG, taken at `scale`) of row i's
 * crop, or undefined when it could not be captured: the row then shows a note in place of it.
 */
export async function renderSummary(layout: SummaryLayout, crops: readonly (string | undefined)[], scale: number): Promise<string> {
  const canvas = new OffscreenCanvas(Math.ceil(layout.width * scale), Math.ceil(layout.height * scale));
  const g = canvas.getContext('2d');
  if (!g) throw new Error('The browser could not create a canvas to draw the picture on.');
  g.scale(scale, scale);
  g.fillStyle = BACKGROUND;
  g.fillRect(0, 0, layout.width, layout.height);
  drawHeader(g, layout);
  for (const [i, row] of layout.rows.entries()) {
    const bitmap = await bitmapOf(crops[i]);
    try {
      drawCropOrNote(g, row, bitmap);
      drawMarker(g, row);
    } finally {
      bitmap?.close();
    }
    drawRowText(g, row);
  }
  if (layout.moreLine) {
    g.font = FONTS.bold;
    g.fillStyle = INK;
    g.fillText(layout.moreLine.text, 16, layout.moreLine.y);
  }
  return toDataUrl(canvas);
}
