/**
 * The pixel size of an image read from its header bytes, without decoding it. A file of a few
 * hundred kilobytes can declare tens of thousands of pixels a side; decoding that would take
 * gigabytes of the side panel's memory, so view_images checks the size first.
 */

/** Pixels per image at most (about 8000×6250): beyond it the image gets a placeholder cell. */
export const MAX_IMAGE_PIXELS = 50_000_000;
/** Bytes from the start of the file in which the size is looked for (a JPEG's comes after its metadata). */
export const SIZE_HEADER_BYTES = 512 * 1024;

export interface PixelSize {
  w: number;
  h: number;
}

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b: Uint8Array, i: number) => b[i] * 0x1000000 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
const u32le = (b: Uint8Array, i: number) => b[i + 3] * 0x1000000 + ((b[i + 2] << 16) | (b[i + 1] << 8) | b[i]);
const tag = (b: Uint8Array, i: number, s: string) => i + s.length <= b.length && [...s].every((c, k) => b[i + k] === c.charCodeAt(0));

function pngSize(b: Uint8Array): PixelSize | undefined {
  if (b.length < 24 || b[0] !== 0x89 || !tag(b, 1, 'PNG') || !tag(b, 12, 'IHDR')) return undefined;
  return { w: u32be(b, 16), h: u32be(b, 20) };
}

function gifSize(b: Uint8Array): PixelSize | undefined {
  if (b.length < 10 || !(tag(b, 0, 'GIF87a') || tag(b, 0, 'GIF89a'))) return undefined;
  return { w: u16le(b, 6), h: u16le(b, 8) };
}

function bmpSize(b: Uint8Array): PixelSize | undefined {
  if (b.length < 26 || !tag(b, 0, 'BM')) return undefined;
  // The height is signed: negative for a top-down bitmap.
  return { w: u32le(b, 18), h: Math.abs(u32le(b, 22) | 0) };
}

/** Frame headers (SOF0–SOF15) carry the size; DHT, JPG and DAC share their number range but do not. */
const isFrameHeader = (marker: number) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

function jpegSize(b: Uint8Array): PixelSize | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 <= b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1];
    // Fill bytes before a marker.
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (isFrameHeader(marker)) return { w: u16be(b, i + 7), h: u16be(b, i + 5) };
    i += 2 + u16be(b, i + 2);
  }
  return undefined;
}

function webpSize(b: Uint8Array): PixelSize | undefined {
  if (b.length < 25 || !tag(b, 0, 'RIFF') || !tag(b, 8, 'WEBP')) return undefined;
  if (tag(b, 12, 'VP8L') && b[20] === 0x2f) {
    const v = u32le(b, 21);
    return { w: (v & 0x3fff) + 1, h: (Math.floor(v / 0x4000) & 0x3fff) + 1 };
  }
  if (b.length < 30) return undefined;
  if (tag(b, 12, 'VP8X')) return { w: u24le(b, 24) + 1, h: u24le(b, 27) + 1 };
  if (tag(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { w: u16le(b, 26) & 0x3fff, h: u16le(b, 28) & 0x3fff };
  return undefined;
}

/** AVIF and HEIC keep the size in an "ispe" box; the largest one is the image (the others are thumbnails). */
function isoSize(b: Uint8Array): PixelSize | undefined {
  if (b.length < 12 || !tag(b, 4, 'ftyp')) return undefined;
  let best: PixelSize | undefined;
  for (let i = 8; i + 16 <= b.length; i++) {
    if (!tag(b, i, 'ispe')) continue;
    const size = { w: u32be(b, i + 8), h: u32be(b, i + 12) };
    if (!best || size.w * size.h > best.w * best.h) best = size;
  }
  return best;
}

const READERS = [pngSize, jpegSize, gifSize, webpSize, isoSize, bmpSize];

/** The declared pixel size, or undefined for a format without one here (SVG) or a header cut short. */
export function imageSize(bytes: Uint8Array): PixelSize | undefined {
  for (const read of READERS) {
    const size = read(bytes);
    if (size) return size;
  }
  return undefined;
}

/** Why this image is not decoded, or undefined when it may be. */
export function pixelRefusal(bytes: Uint8Array): string | undefined {
  const size = imageSize(bytes);
  return size && size.w * size.h > MAX_IMAGE_PIXELS ? `too many pixels to decode (${size.w}×${size.h})` : undefined;
}
