// Messages between the translation content script (one per frame), the
// service worker that calls the model, and the side panel.
import type { LangSetting } from '../i18n';
import type { TranslateEngine, TranslateMode, TranslateStyle } from '../settings-store';
import type { ImageItem } from './prompt';
import type { Region } from './tiles';

export const PORT_NAME = 'bp-translate';
export const CMD = 'bp-tr';
export const STATUS = 'bp-tr-status';
export const VIEW = 'bp-tr-view';

/**
 * The settings the content script works with. It runs inside web pages' processes, so it is
 * handed only these: the model connections, API keys and the MCP token never leave the
 * extension's own pages (chrome.storage.local is closed to content scripts).
 */
export interface TranslateView {
  language?: LangSetting;
  target?: string;
  mode?: TranslateMode;
  style?: TranslateStyle;
  engine?: TranslateEngine;
  /** Per-hostname engine overrides (nothing secret). */
  siteEngines?: Record<string, TranslateEngine>;
  imageMinSize?: number;
  imageMaxSide?: number;
}

/** Content script → service worker: asks for the TranslateView. */
export interface ViewRequest {
  type: typeof VIEW;
}

export type ImageSource =
  /** Pixels the content script read itself (same-origin, blob: and data: images, canvases, screen captures). */
  | { type: 'data'; dataUrl: string }
  /** An image URL the service worker downloads (cross-origin images); region is cut out of it. */
  /** size and imageId identify the image load whose pieces may share a download. */
  | { type: 'url'; url: string; pageUrl: string; size?: [number, number]; imageId?: string };

/** Content script → service worker, over the port. */
export type PortRequest =
  | { kind: 'text'; id: number; texts: string[]; target: string; markers: boolean; context?: string; bypassCache?: boolean }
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
  | 'selection'
  /** The settings changed; view carries the new ones. */
  | 'view';

export interface CommandMessage {
  type: typeof CMD;
  cmd: Command;
  srcUrl?: string;
  text?: string;
  view?: TranslateView;
}

export interface TranslateStatus {
  target: string;
  text: { on: boolean; found: number; done: number; pending: number; failed: number };
  images: { on: boolean; found: number; done: number; working: number; failed: number };
  /** Last error worth showing (model unreachable, not a vision model…). */
  error?: string;
  engine?: TranslateEngine;
}

export interface StatusMessage {
  type: typeof STATUS;
  status: TranslateStatus;
}
