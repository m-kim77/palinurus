import type { RawPixels } from './visible-pixels';

/** A base64 PNG of a capture as raw RGBA. `scale` is captured pixels per CSS px, from the clip's CSS width. */
export async function decodePixels(base64: string, cssWidth: number): Promise<RawPixels & { scale: number }> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (!g) throw new Error('no canvas');
    g.drawImage(bmp, 0, 0);
    const { data } = g.getImageData(0, 0, bmp.width, bmp.height);
    return { data, width: bmp.width, height: bmp.height, scale: bmp.width / Math.max(1, cssWidth) };
  } finally {
    bmp.close();
  }
}
