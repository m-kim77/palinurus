// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetChromeTranslators } from '../../src/translate/chrome-ai';
import { TextTranslator } from '../../src/translate/text';
import type { Bridge } from '../../src/translate/bridge';

describe('TextTranslator engine=chrome never falls back to bridge (S4)', () => {
  afterEach(() => {
    resetChromeTranslators();
    delete (globalThis as any).Translator;
    delete (globalThis as any).LanguageDetector;
    vi.unstubAllGlobals();
  });

  it('leaves untranslatable paragraphs untranslated with a clear status message and never calls bridge in chrome mode, while auto still falls back', async () => {
    document.title = 'Private Internal Dashboard';
    document.body.innerHTML = '<p id="p1">Hello world from the page</p><p id="p2">Bonjour le monde entier</p>';

    const observed: Element[] = [];
    let ioCb: ((entries: any[]) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: any[]) => void) {
          ioCb = cb;
        }
        observe(el: Element) {
          observed.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );

    vi.stubGlobal('chrome', {
      i18n: {
        detectLanguage: (text: string, cb: (r: any) => void) => {
          if (text.includes('Bonjour')) cb({ isReliable: true, languages: [{ language: 'fr', percentage: 100 }] });
          else cb({ isReliable: true, languages: [{ language: 'en', percentage: 100 }] });
        },
      },
    });

    // Chrome supports en->ko, but NOT fr->ko
    (globalThis as any).Translator = {
      availability: async ({ sourceLanguage, targetLanguage }: { sourceLanguage: string; targetLanguage: string }) =>
        sourceLanguage === 'en' && targetLanguage === 'ko' ? 'available' : 'downloadable',
      create: async () => ({ translate: async (s: string) => `[CHROME-KO] ${s}` }),
    };

    const bridgeRequest = vi.fn(async () => ({ ok: true as const, texts: ['[LLM-KO] Bonjour le monde entier'] }));
    const bridge = { request: bridgeRequest } as unknown as Bridge;

    // 1) engine: 'chrome' -> must NEVER call bridge, must translate en via Chrome, leave fr untranslated with status error
    const trChrome = new TextTranslator(bridge, () => {}, () => {});
    trChrome.start({ target: 'ko', mode: 'dual', engine: 'chrome' });
    await new Promise((r) => setTimeout(r, 80));
    ioCb?.(observed.map((target) => ({ target, isIntersecting: true })));
    await new Promise((r) => setTimeout(r, 50));

    expect(bridgeRequest).not.toHaveBeenCalled();
    expect(document.getElementById('p1')?.textContent).toContain('[CHROME-KO]');
    expect(document.getElementById('p2')?.textContent).toBe('Bonjour le monde entier');
    expect(trChrome.stats().failed).toBe(1);
    expect(trChrome.error).toBeTruthy();
    // No "↻ LLM" button in chrome-only mode
    expect(document.querySelector('bp-tr-btn')).toBeNull();
    trChrome.stop();

    // 2) engine: 'auto' -> translates en via Chrome and falls back to bridge LLM for fr
    observed.length = 0;
    const trAuto = new TextTranslator(bridge, () => {}, () => {});
    trAuto.start({ target: 'ko', mode: 'dual', engine: 'auto' });
    await new Promise((r) => setTimeout(r, 80));
    ioCb?.(observed.map((target) => ({ target, isIntersecting: true })));
    await new Promise((r) => setTimeout(r, 50));

    expect(bridgeRequest).toHaveBeenCalledTimes(1);
    expect(document.getElementById('p1')?.textContent).toContain('[CHROME-KO]');
    expect(document.getElementById('p2')?.textContent).toContain('[LLM-KO]');
    expect(trAuto.error).toBeUndefined();
    trAuto.stop();
  });
});

async function checkParagraph(check: (request: ReturnType<typeof vi.fn>) => void) {
  const request = vi.fn(async () => ({ ok: true, texts: ['번역 결과'] }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private cb: (entries: unknown[]) => void) {}
    observe(target: Element) { if (target.id === 'parent') this.cb([{ target, isIntersecting: true }]); }
    disconnect() {}
    unobserve() {}
  });
  const tr = new TextTranslator({ request } as unknown as Bridge, () => {}, () => {});
  try {
    tr.start({ target: 'ko', mode: 'dual', engine: 'llm' });
    await vi.waitFor(() => expect(document.querySelector('#parent > bp-tr')).toBeTruthy());
    await check(request);
  } finally {
    tr.stop();
    vi.unstubAllGlobals();
  }
}

it('sends punctuation, numbers and spaces between inline links', async () => {
  document.body.innerHTML = '<p id="parent"><a style="display:inline">Smith</a>, <a style="display:inline">Jones</a> <b style="display:inline">wrote</b> 12 <i style="display:inline">pages.</i></p>';
  await checkParagraph((request) => {
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ texts: ['Smith, Jones wrote 12 pages.'] }), expect.anything());
  });
});

it('places a list translation before child items despite trailing indentation', async () => {
  document.body.innerHTML = '<ul><li id="parent">Events <b style="display:inline">2026</b><ul><li>Details</li></ul>\n  </li></ul>';
  await checkParagraph(() => {
    expect(document.querySelector('#parent > bp-tr')?.nextElementSibling?.tagName).toBe('UL');
  });
});

it('reads counters once and only requests another translation for a word change', async () => {
  document.body.innerHTML = '<p id="parent">Visitors: <span style="display:inline">100</span></p>';
  await checkParagraph(async (request) => {
    const counter = document.querySelector('span')!;
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ texts: ['Visitors: 100'] }), expect.anything());
    counter.firstChild!.nodeValue = '101';
    await new Promise((resolve) => setTimeout(resolve, 180));
    counter.textContent = '102';
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(request).toHaveBeenCalledTimes(1);
    document.querySelector('#parent')!.firstChild!.nodeValue = 'Readers: ';
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ texts: ['Readers: 102'] }), expect.anything());
  });
});
