/** The layout maths of view_images' contact sheet: a near-square grid of square cells. */

export const SHEET_CELL = 256;
export const SHEET_MAX_SIDE = 1568;

export interface SheetLayout {
  cols: number;
  rows: number;
  cell: number;
  width: number;
  height: number;
}

export function sheetLayout(count: number, opts: { cell?: number; maxSide?: number } = {}): SheetLayout {
  const n = Math.max(1, count);
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const maxSide = opts.maxSide ?? SHEET_MAX_SIDE;
  const cell = Math.min(opts.cell ?? SHEET_CELL, Math.floor(maxSide / Math.max(cols, rows)));
  return { cols, rows, cell, width: cols * cell, height: rows * cell };
}

export function cellOrigin(index: number, l: SheetLayout): { x: number; y: number } {
  return { x: (index % l.cols) * l.cell, y: Math.floor(index / l.cols) * l.cell };
}

/** Where an image of w×h goes inside a square cell: as large as fits, shape kept, centred. Unknown sizes fill the cell. */
export function fitInCell(w: number, h: number, cell: number): { x: number; y: number; w: number; h: number } {
  if (!(w > 0 && h > 0)) return { x: 0, y: 0, w: cell, h: cell };
  const scale = Math.min(cell / w, cell / h);
  const fw = Math.round(w * scale);
  const fh = Math.round(h * scale);
  return { x: Math.round((cell - fw) / 2), y: Math.round((cell - fh) / 2), w: fw, h: fh };
}
