import { debuggerManager } from './debugger';
import { formatSnapshot } from './format';
import {
  domSnapshot,
  keepInTab,
  locateRef,
  pageText,
  readValue,
  scrollInfo,
  selectContents,
  selectOption,
  setInputValue,
  waitForDomQuiet,
  type ElementPoint,
  type PageSnapshot,
} from './injected';
import { sleep } from '../timers';
import { parseKeyCombo } from './keys';
import { networkLog } from './network';

async function exec<A extends any[], R>(tabId: number, func: (...args: A) => R, args: A): Promise<R> {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' });
    return res?.result as R;
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (/cannot be scripted|cannot access|chrome:\/\/|extensions gallery/i.test(msg)) {
      throw new Error('이 페이지(chrome://, 웹스토어, PDF 뷰어 등)는 확장 프로그램이 읽거나 제어할 수 없습니다.');
    }
    throw new Error(msg);
  }
}

export function isControllableUrl(url?: string) {
  if (!url) return false;
  return /^(https?|file):/i.test(url) && !/^https:\/\/chromewebstore\.google\.com/i.test(url) && !/^https:\/\/chrome\.google\.com\/webstore/i.test(url);
}

export interface ActionResult {
  text: string;
  images?: string[];
}

const FORMATS: Record<string, string> = {
  date: 'YYYY-MM-DD',
  time: 'HH:MM (24h)',
  'datetime-local': 'YYYY-MM-DDTHH:MM',
  month: 'YYYY-MM',
  week: 'YYYY-Www',
};

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** Typed text counts as landed if the field contains it, ignoring formatting (e.g. phone dashes). */
function matches(value: string, typed: string) {
  return value.includes(typed) || norm(value).includes(norm(typed));
}

/** Executes browser actions on one tab. */
export class BrowserController {
  constructor(public tabId: number) {}

  async tab() {
    return chrome.tabs.get(this.tabId);
  }

  async snapshot(opts = { maxElements: 150, maxOffscreen: 40, maxText: 2500 }): Promise<PageSnapshot> {
    const tab = await this.tab();
    if (!isControllableUrl(tab.url)) {
      throw new Error(`현재 탭(${tab.url || '빈 탭'})은 제어할 수 없는 페이지입니다. 일반 웹페이지(http/https)로 이동하세요.`);
    }
    return exec(this.tabId, domSnapshot, [opts]);
  }

  async snapshotText() {
    return formatSnapshot(await this.snapshot());
  }

  async fullText(offset = 0, maxChars = 12000) {
    return exec(this.tabId, pageText, [offset, maxChars]);
  }

  async screenshot(): Promise<string> {
    const res = await debuggerManager.send<{ data: string }>(this.tabId, 'Page.captureScreenshot', {
      format: 'jpeg',
      quality: 60,
      captureBeyondViewport: false,
    });
    return `data:image/jpeg;base64,${res.data}`;
  }

  /**
   * Waits until the page has settled: not loading, network idle for a moment,
   * and the DOM no longer changing (SPAs render results after the response).
   */
  async settle(maxMs = 10000) {
    const start = Date.now();
    await sleep(300);
    let idleSince = 0;
    while (Date.now() - start < maxMs) {
      const tab = await this.tab().catch(() => null);
      if (!tab) return;
      const loading = tab.status === 'loading';
      if (!loading && networkLog.inflightCount(this.tabId) === 0) {
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= 300) break;
      } else idleSince = 0;
      // Long-polling / streaming / beacon requests may never finish; don't wait on them forever.
      if (!loading && Date.now() - start > 3000) break;
      await sleep(100);
    }
    await exec(this.tabId, waitForDomQuiet, [400, 2500]).catch(() => {});
  }

  private async locate(ref: number): Promise<Required<Pick<ElementPoint, 'x' | 'y'>> & ElementPoint> {
    const p = await exec(this.tabId, locateRef, [ref, true]);
    if (!p?.ok) throw new Error(p?.error ?? `ref ${ref} not found`);
    await sleep(60);
    return p as any;
  }

  private async mouseClick(x: number, y: number, clickCount = 1) {
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount });
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
  }

  async pressKey(combo: string) {
    const { spec, modifiers } = parseKeyCombo(combo);
    const base = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      nativeVirtualKeyCode: spec.keyCode,
      modifiers,
    };
    await debuggerManager.send(this.tabId, 'Input.dispatchKeyEvent', {
      type: spec.text ? 'keyDown' : 'rawKeyDown',
      ...base,
      ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
    });
    await debuggerManager.send(this.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async click(ref: number, double = false): Promise<string> {
    const p = await this.locate(ref);
    await exec(this.tabId, keepInTab, [ref]);
    await this.mouseClick(p.x, p.y, 1);
    if (double) await this.mouseClick(p.x, p.y, 2);
    return `Clicked [${ref}] <${p.tag}>${p.covered ? ` (note: point was covered by ${p.covered}; if nothing happened, close the overlay first)` : ''}`;
  }

  async type(ref: number, text: string, opts: { clear?: boolean; submit?: boolean } = {}): Promise<string> {
    const p = await this.locate(ref);
    await this.mouseClick(p.x, p.y);
    await sleep(50);
    if (opts.clear !== false) {
      await exec(this.tabId, selectContents, [ref]);
      if (!text) await this.pressKey('Backspace');
    }
    if (text) await debuggerManager.send(this.tabId, 'Input.insertText', { text });
    let note = '';
    if (text) {
      // Verify the text actually landed; some inputs (time/date/masked) ignore typed text.
      await sleep(80);
      let v = await exec(this.tabId, readValue, [ref]);
      if (v && !matches(v.value, text) && /^(date|time|datetime-local|month|week|color|range|number)$/.test(v.type)) {
        await exec(this.tabId, setInputValue, [ref, text]);
        v = await exec(this.tabId, readValue, [ref]);
      }
      if (v && !v.editable) throw new Error(`[${ref}] is not a text field (it is <${v.type}>). Pick an input/textbox ref.`);
      if (v && !v.value.trim()) {
        throw new Error(
          `Typing into [${ref}] had no effect — the field is still empty.` +
            (/^(date|time|datetime-local|month|week)$/.test(v.type)
              ? ` It is a ${v.type} field; use the format ${FORMATS[v.type]}.`
              : ' Check that this is the right field.'),
        );
      }
      if (v && !matches(v.value, text)) note = ` (field now shows ${JSON.stringify(v.value.slice(0, 80))})`;
    }
    if (opts.submit) {
      await exec(this.tabId, keepInTab, [ref]);
      await sleep(50);
      await this.pressKey('Enter');
    }
    return `Typed ${JSON.stringify(text.length > 60 ? text.slice(0, 60) + '…' : text)} into [${ref}]${note}${opts.submit ? ' and pressed Enter' : ''}`;
  }

  async select(ref: number, option: string): Promise<string> {
    const r = await exec(this.tabId, selectOption, [ref, option]);
    if (!r.ok) throw new Error(r.error);
    return `Selected "${r.selected}" in [${ref}]`;
  }

  async scroll(direction: 'up' | 'down' | 'left' | 'right', amount: number | undefined, ref?: number): Promise<string> {
    const info = await exec(this.tabId, scrollInfo, []);
    let { x, y } = info;
    if (ref) {
      const p = await exec(this.tabId, locateRef, [ref, false]);
      if (p?.ok) ({ x, y } = p as { x: number; y: number });
    }
    const px = amount ?? Math.round((direction === 'up' || direction === 'down' ? info.h : info.w) * 0.8);
    const deltaX = direction === 'left' ? -px : direction === 'right' ? px : 0;
    const deltaY = direction === 'up' ? -px : direction === 'down' ? px : 0;
    await debuggerManager.send(this.tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
    await sleep(300);
    return `Scrolled ${direction} ${px}px`;
  }

  async navigate(url: string): Promise<string> {
    let target = url.trim();
    if (!/^[a-z]+:/i.test(target)) target = `https://${target}`;
    await chrome.tabs.update(this.tabId, { url: target });
    await this.waitForLoad();
    return `Navigated to ${target}`;
  }

  async back(): Promise<string> {
    await chrome.tabs.goBack(this.tabId);
    await this.waitForLoad();
    return 'Went back';
  }

  private async waitForLoad(maxMs = 15000) {
    const start = Date.now();
    await sleep(300);
    while (Date.now() - start < maxMs) {
      const t = await this.tab();
      if (t.status === 'complete') return;
      await sleep(200);
    }
  }
}
