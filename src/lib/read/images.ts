/** list_images: the page's images as a numbered text table. */
import { formatSize } from '../files/store';
import { redactUrl } from '../browser/network';
import type { ListImagesArgs } from './limits';

export type ImageKind = 'img' | 'picture' | 'poster' | 'background';

/** One image as the page reports it (see collectImages in injected-read.ts). */
export interface RawImage {
  url: string;
  kind: ImageKind;
  /** Rendered size in CSS px. */
  w: number;
  h: number;
  /** Natural size, when known. */
  nw?: number;
  nh?: number;
  alt?: string;
  /** The link the image sits in. */
  link?: string;
  inView: boolean;
}

export interface ImageItem extends RawImage {
  id: string;
}

export interface ImageList {
  items: ImageItem[];
  /** Distinct images left out for being smaller than min_size on their shorter side. */
  skippedSmall: number;
}

const URL_CHARS = 200;
const ALT_CHARS = 80;

/** Deduped by URL (first occurrence wins), images below min_size left out and counted, the rest numbered i1, i2… */
export function buildImageList(raw: readonly RawImage[], opts: Pick<ListImagesArgs, 'minSize' | 'inViewOnly'>): ImageList {
  const seen = new Set<string>();
  const small = new Set<string>();
  const kept: RawImage[] = [];
  for (const img of raw) {
    if (!img.url || seen.has(img.url)) continue;
    if (Math.min(img.w, img.h) < opts.minSize) {
      small.add(img.url);
      continue;
    }
    seen.add(img.url);
    small.delete(img.url);
    kept.push(img);
  }
  const shown = opts.inViewOnly ? kept.filter((i) => i.inView) : kept;
  return { items: shown.map((img, i) => ({ ...img, id: `i${i + 1}` })), skippedSmall: [...small].filter((u) => !seen.has(u)).length };
}

/** A data: URL as its type and decoded size: the bytes themselves are of no use in a table. */
export function shortDataUrl(url: string): string {
  const comma = url.indexOf(',');
  const head = url.slice(5, comma < 0 ? undefined : comma);
  const type = head.split(';')[0] || 'unknown';
  const body = comma < 0 ? '' : url.slice(comma + 1);
  const bytes = /;base64$/i.test(head) ? Math.floor((body.replace(/=+$/, '').length * 3) / 4) : safeDecodedLength(body);
  return `data:${type} (${formatSize(bytes)})`;
}

function safeDecodedLength(s: string): number {
  try {
    return decodeURIComponent(s).length;
  } catch {
    return s.length;
  }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

type Mask = (s: string) => string;
const same: Mask = (s) => s;

/** How a URL is shown: data: URLs shortened, saved secrets masked and credentials in the query hidden before a long one is cut. */
export function displayUrl(url: string, mask: Mask = same): string {
  if (/^data:/i.test(url)) return shortDataUrl(url);
  return clip(mask(redactUrl(url)), URL_CHARS);
}

/** One line of the table. Page text (alt, URLs) is masked before it is cut, so no part of a secret is left at the cut. */
export function formatImageLine(i: ImageItem, mask: Mask = same): string {
  const parts = [
    i.id,
    `${Math.round(i.w)}×${Math.round(i.h)}`,
    i.nw && i.nh ? `(natural ${i.nw}×${i.nh})` : '',
    i.kind === 'img' ? '' : i.kind,
    i.alt ? JSON.stringify(clip(mask(i.alt.replace(/\s+/g, ' ').trim()), ALT_CHARS)) : '',
    displayUrl(i.url, mask),
    i.link ? `link ${displayUrl(i.link, mask)}` : '',
    i.inView ? 'in view' : '',
  ];
  return parts.filter(Boolean).join('  ');
}

export function formatImageList(list: ImageList, args: ListImagesArgs, mask: Mask = same): string {
  const page = list.items.slice(args.offset, args.offset + args.limit);
  const remaining = Math.max(0, list.items.length - args.offset - page.length);
  const scope = args.inViewOnly ? ' in view' : '';
  if (!list.items.length) {
    return `No images${scope} of at least ${args.minSize} px on the shorter side${list.skippedSmall ? ` (${list.skippedSmall} skipped as smaller)` : ''}.`;
  }
  const totals = [
    `Shown ${page.length}${page.length ? ` (${page[0].id}–${page[page.length - 1].id})` : ''} of ${list.items.length} images${scope}`,
    `${list.skippedSmall} skipped as smaller than ${args.minSize} px`,
    `${remaining} remaining${remaining ? ` (call again with offset=${args.offset + page.length})` : ''}`,
  ].join('; ');
  const footer = `${totals}. Ids stay valid until the next list_images call or navigation; pass them to view_images to look at the images.`;
  return [...page.map((i) => formatImageLine(i, mask)), footer].join('\n');
}
