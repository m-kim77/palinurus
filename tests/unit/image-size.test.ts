import { describe, expect, it } from 'vitest';
import { imageSize, MAX_IMAGE_PIXELS, pixelRefusal } from '../../src/lib/read/image-size';

const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16be = (n: number) => [(n >> 8) & 255, n & 255];
const u16le = (n: number) => [n & 255, (n >> 8) & 255];
const u24le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
const u32le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const bytes = (...parts: number[][]) => new Uint8Array(parts.flat());

const png = (w: number, h: number) => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], u32be(13), ascii('IHDR'), u32be(w), u32be(h));
const gif = (w: number, h: number) => bytes(ascii('GIF89a'), u16le(w), u16le(h));
/** SOI, an APP0 segment to skip, then the frame header. */
const jpeg = (w: number, h: number, sof = 0xc0) => bytes([0xff, 0xd8], [0xff, 0xe0], u16be(6), [1, 2, 3, 4], [0xff, sof], u16be(11), [8], u16be(h), u16be(w));
const riff = (chunk: number[]) => bytes(ascii('RIFF'), u32le(4 + chunk.length), ascii('WEBP'), chunk);
const webpX = (w: number, h: number) => riff([...ascii('VP8X'), ...u32le(10), 0, 0, 0, 0, ...u24le(w - 1), ...u24le(h - 1)]);
const webpLossy = (w: number, h: number) => riff([...ascii('VP8 '), ...u32le(10), 0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(w), ...u16le(h)]);
const webpLossless = (w: number, h: number) => {
  const v = ((h - 1) << 14) | (w - 1);
  return riff([...ascii('VP8L'), ...u32le(5), 0x2f, ...u32le(v >>> 0)]);
};
const avif = (w: number, h: number) => bytes(u32be(24), ascii('ftypavif'), [0, 0, 0, 0], ascii('ispe'), [0, 0, 0, 0], u32be(w), u32be(h));
const bmp = (w: number, h: number) => bytes(ascii('BM'), new Array(16).fill(0), u32le(w), u32le(h >>> 0));

describe('image size from the header bytes', () => {
  it('reads the pixel size of each common format without decoding it', () => {
    expect(imageSize(png(640, 480))).toEqual({ w: 640, h: 480 });
    expect(imageSize(gif(320, 200))).toEqual({ w: 320, h: 200 });
    expect(imageSize(jpeg(1920, 1080))).toEqual({ w: 1920, h: 1080 });
    expect(imageSize(jpeg(800, 600, 0xc2))).toEqual({ w: 800, h: 600 });
    expect(imageSize(webpX(4000, 3000))).toEqual({ w: 4000, h: 3000 });
    expect(imageSize(webpLossy(500, 400))).toEqual({ w: 500, h: 400 });
    expect(imageSize(webpLossless(1234, 567))).toEqual({ w: 1234, h: 567 });
    expect(imageSize(avif(3000, 2000))).toEqual({ w: 3000, h: 2000 });
    expect(imageSize(bmp(100, -50))).toEqual({ w: 100, h: 50 });
  });

  it('gives nothing for bytes it does not know or that are cut short', () => {
    expect(imageSize(new Uint8Array())).toBeUndefined();
    expect(imageSize(bytes(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBeUndefined();
    expect(imageSize(png(640, 480).subarray(0, 18))).toBeUndefined();
    expect(imageSize(jpeg(10, 10).subarray(0, 12))).toBeUndefined();
  });

  it('refuses an image with more pixels than the cap, and lets the rest and SVG through', () => {
    expect(pixelRefusal(png(60000, 60000))).toBe('too many pixels to decode (60000×60000)');
    expect(pixelRefusal(jpeg(65000, 65000))).toMatch(/too many pixels/);
    const side = Math.floor(Math.sqrt(MAX_IMAGE_PIXELS));
    expect(pixelRefusal(png(side, side))).toBeUndefined();
    expect(pixelRefusal(bytes(ascii('<svg/>')))).toBeUndefined();
  });

  it('refuses a bitmap whose size it cannot read, instead of decoding it blind', () => {
    // A JPEG whose metadata runs past the bytes looked at: its frame header, and so its size, is not seen.
    const longMetadata = bytes([0xff, 0xd8], [0xff, 0xe1], u16be(0xfff0), new Array(64).fill(0));
    expect(imageSize(longMetadata)).toBeUndefined();
    expect(pixelRefusal(longMetadata)).toMatch(/size could not be read/);
    expect(pixelRefusal(png(640, 480).subarray(0, 18))).toMatch(/size could not be read/);
    expect(pixelRefusal(bytes(ascii('random bytes, no image header')))).toMatch(/size could not be read/);
    expect(pixelRefusal(new Uint8Array())).toMatch(/size could not be read/);
  });

  it('lets SVG through in its usual spellings: it is drawn at the cell size, not decoded at its own', () => {
    for (const text of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '\ufeff<?xml version="1.0"?>\n<!-- logo -->\n<svg/>', '  <!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<svg/>']) {
      expect(pixelRefusal(new TextEncoder().encode(text)), text).toBeUndefined();
    }
    // Not SVG just because it is text or says svg somewhere.
    expect(pixelRefusal(new TextEncoder().encode('<html><body><svg/></body></html>'))).toMatch(/size could not be read/);
  });

  it('reads an icon file, including a PNG inside it', () => {
    const icoDir = (entries: { w: number; h: number; offset: number; size: number }[]) =>
      bytes([0, 0], u16le(1), u16le(entries.length), ...entries.map((e) => [e.w & 255, e.h & 255, 0, 0, ...u16le(1), ...u16le(32), ...u32le(e.size), ...u32le(e.offset)]));
    const plain = icoDir([{ w: 16, h: 16, offset: 22, size: 40 }]);
    expect(imageSize(bytes([...plain], new Array(40).fill(0)))).toEqual({ w: 16, h: 16 });
    // 0 means 256.
    expect(imageSize(bytes([...icoDir([{ w: 0, h: 0, offset: 22, size: 40 }])], new Array(40).fill(0)))).toEqual({ w: 256, h: 256 });
    const inner = png(60000, 60000);
    const withPng = bytes([...icoDir([{ w: 0, h: 0, offset: 22, size: inner.length }])], [...inner]);
    expect(pixelRefusal(withPng)).toMatch(/too many pixels/);
  });
});
