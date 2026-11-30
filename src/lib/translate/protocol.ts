// Messages between the translation content script (one per frame), the
// service worker that calls the model, and the side panel.
import type { ImageItem } from './prompt';
import type { Region } from './tiles';

export const PORT_NAME = 'bp-translate';
export const CMD = 'bp-tr';
export const STATUS = 'bp-tr-status';

export type ImageSource =
  /** Pixels the content script read itself (same-origin, blob: and data: images, canvases, screen captures). */
  | { type: 'data'; dataUrl: string }
  /** An image URL the service worker downloads (cross-origin images); region is cut out of it. */
  /** size: the image's natural size on the page now, so an older download of the same address is not used. */
  | { type: 'url'; url: string; pageUrl: string; size?: [number, number] };

/** Content script → service worker, over the port. */
export type PortRequest =
  | { kind: 'text'; id: number; texts: string[]; target: string; markers: boolean; context?: string }
  | { kind: 'image'; id: number; source: ImageSource; region: Region; target: string; cacheKey?: string }
  /** Screenshot of the visible tab cut to rect (CSS px of the viewport); answered right away, not queued behind the model. */
  | { kind: 'capture'; id: number; rect: { x: number; y: number; width: number; height: number }; viewportWidth: number }
  | { kind: 'cancel'; id: number }
  | { kind: 'ping' };

export type PortResponse =
  | { id: number; ok: true; texts?: string[]; items?: ImageItem[]; dataUrl?: string; cached?: boolean }
  | { id: number; ok: false; error: string; /** The URL could not be downloaded; a screen capture may still work. */ fetchFailed?: boolean };

export type Command =
  | 'ping'
  | 'status'
  | 'text-on'
  | 'text-off'
  | 'text-toggle'
  | 'images-on'
  | 'images-off'
  | 'images-toggle'
  | 'off'
  /** Send again what failed (the model server was down, say). */
  | 'retry'
  /** Translate one image (right-click menu); srcUrl names it. */
  | 'image'
  /** Show a translation of the selected text next to it. */
  | 'selection';

export interface CommandMessage {
  type: typeof CMD;
  cmd: Command;
  srcUrl?: string;
  text?: string;
}

export interface TranslateStatus {
  target: string;
  text: { on: boolean; found: number; done: number; pending: number; failed: number };
  images: { on: boolean; found: number; done: number; working: number; failed: number };
  /** Last error worth showing (model unreachable, not a vision model…). */
  error?: string;
  engine?: 'llm' | 'chrome';
}

export interface StatusMessage {
  type: typeof STATUS;
  status: TranslateStatus;
}
