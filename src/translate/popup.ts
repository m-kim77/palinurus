// Right-click a selection → "Translate": a small card next to the selection
// with the translation and a copy button.
import { t } from '../lib/i18n';
import { findLanguage } from '../lib/translate/languages';
import type { Bridge } from './bridge';

const CSS = `
:host { all: initial; }
.card {
  position: fixed; z-index: 2147483647; max-width: min(420px, calc(100vw - 24px)); min-width: 220px;
  background: #fff; color: #1d2129; border: 1px solid #dfe2e8; border-radius: 10px;
  box-shadow: 0 8px 28px rgba(0,0,0,.18); font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', 'Segoe UI', sans-serif;
}
.head { display: flex; align-items: center; gap: 6px; padding: 6px 8px 4px 12px; color: #6b7280; font-size: 12px; }
.head .sp { flex: 1; }
button { all: unset; cursor: pointer; padding: 2px 7px; border-radius: 6px; color: #6b7280; font-size: 12px; }
button:hover { background: #f1f2f4; color: #1d2129; }
.body { padding: 2px 12px 10px; white-space: pre-wrap; word-break: break-word; max-height: 50vh; overflow: auto; }
.body.err { color: #dc2626; font-size: 13px; }
.spin { display: inline-block; width: 10px; height: 10px; border: 2px solid #dfe2e8; border-top-color: #ff5a1f; border-radius: 50%; animation: s .8s linear infinite; vertical-align: -1px; margin-right: 6px; }
@keyframes s { to { transform: rotate(360deg); } }
@media (prefers-color-scheme: dark) {
  .card { background: #1f2227; color: #e6e8eb; border-color: #343941; }
  button:hover { background: #2a2e35; color: #e6e8eb; }
}
`;

export class SelectionPopup {
  private host?: HTMLElement;
  private ctrl?: AbortController;

  constructor(private bridge: Bridge) {}

  close = () => {
    this.ctrl?.abort();
    this.host?.remove();
    this.host = undefined;
    removeEventListener('keydown', this.onKey, true);
    removeEventListener('mousedown', this.onDown, true);
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') this.close();
  };

  private onDown = (e: MouseEvent) => {
    if (this.host && !e.composedPath().includes(this.host)) this.close();
  };

  async show(text: string, target: string) {
    this.close();
    const src = text.trim().slice(0, 5000);
    if (!src) return;
    const sel = getSelection();
    const rect = sel && sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
    const host = document.createElement('bp-pop');
    const root = host.attachShadow({ mode: 'open' });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
    } catch {
      const s = document.createElement('style');
      s.textContent = CSS;
      root.appendChild(s);
    }
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'dialog');
    const head = document.createElement('div');
    head.className = 'head';
    const lang = findLanguage(target);
    head.append(Object.assign(document.createElement('span'), { textContent: `Browser Pilot → ${lang?.native ?? target}` }));
    head.append(Object.assign(document.createElement('span'), { className: 'sp' }));
    const copy = Object.assign(document.createElement('button'), { textContent: t('복사', 'Copy') });
    const close = Object.assign(document.createElement('button'), { textContent: '✕', title: t('닫기 (Esc)', 'Close (Esc)') });
    close.addEventListener('click', this.close);
    head.append(copy, close);
    const body = document.createElement('div');
    body.className = 'body';
    body.setAttribute('lang', target);
    // No innerHTML anywhere: pages with Trusted Types would reject it.
    body.append(Object.assign(document.createElement('span'), { className: 'spin' }), document.createTextNode(t('번역 중…', 'Translating…')));
    card.append(head, body);
    root.appendChild(card);
    document.documentElement.appendChild(host);
    this.host = host;

    // Below the selection, or above it when there is no room.
    const place = () => {
      const h = card.offsetHeight;
      const w = card.offsetWidth;
      const left = rect ? Math.min(Math.max(12, rect.left), innerWidth - w - 12) : (innerWidth - w) / 2;
      const top = rect ? (rect.bottom + 8 + h < innerHeight ? rect.bottom + 8 : Math.max(12, rect.top - h - 8)) : innerHeight / 3;
      Object.assign(card.style, { left: `${left}px`, top: `${top}px` });
    };
    place();
    addEventListener('keydown', this.onKey, true);
    addEventListener('mousedown', this.onDown, true);

    this.ctrl = new AbortController();
    try {
      const res = await this.bridge.request<'text'>({ kind: 'text', texts: [src], target, markers: false, context: document.title }, this.ctrl.signal);
      if (this.host !== host) return;
      if (!res.ok) throw new Error(res.error);
      const out = res.texts?.[0] ?? '';
      body.textContent = out;
      copy.addEventListener('click', () => {
        navigator.clipboard.writeText(out).then(
          () => (copy.textContent = t('복사됨', 'Copied')),
          () => (copy.textContent = t('복사 실패', 'Copy failed')),
        );
      });
    } catch (e) {
      if (this.host !== host) return;
      body.className = 'body err';
      body.textContent = (e as Error).message;
    }
    place();
  }
}
