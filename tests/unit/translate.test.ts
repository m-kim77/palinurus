import { afterEach, describe, expect, it, vi } from 'vitest';
import { translateView } from '../../src/lib/translate/control';
import { DEFAULT_SETTINGS, normalizeSettings } from '../../src/lib/settings-store';
import { chromeTranslate, isMixedOrUncertain, resetChromeTranslators, resolveEngineForHost } from '../../src/translate/chrome-ai';
import { defaultTarget, findLanguage, looksLikeTarget } from '../../src/lib/translate/languages';
import {
  extractJson,
  markSegments,
  normalizeBoxes,
  parseImageItems,
  parseTextBatch,
  repairJson,
  textSystemPrompt,
  unmarkSegments,
} from '../../src/lib/translate/prompt';
import { boxStyle, findBubble, fitScale, inCore, iou, mergeItems, planTiles, toImageSpace } from '../../src/lib/translate/tiles';

describe('languages', () => {
  it('finds languages by code and variant', () => {
    expect(findLanguage('ko')?.english).toBe('Korean');
    expect(findLanguage('en-US')?.code).toBe('en');
    expect(findLanguage('zh-Hant')?.code).toBe('zh-TW');
    expect(findLanguage('zh-hk')?.code).toBe('zh-TW');
    expect(findLanguage('zh')?.code).toBe('zh-CN');
    expect(findLanguage('xx')).toBeUndefined();
  });

  it('defaults to Korean for the Korean UI, else the browser language', () => {
    expect(defaultTarget('ko', 'en-US')).toBe('ko');
    expect(defaultTarget('en', 'ja-JP')).toBe('ja');
    expect(defaultTarget('en', 'xx')).toBe('en');
  });

  it('recognises text already in the target script', () => {
    expect(looksLikeTarget('안녕하세요, 반갑습니다', 'ko')).toBe(true);
    expect(looksLikeTarget('Hello there', 'ko')).toBe(false);
    expect(looksLikeTarget('こんにちは、世界', 'ja')).toBe(true);
    // Kanji only reads as Chinese, not Japanese
    expect(looksLikeTarget('中文内容测试', 'ja')).toBe(false);
    expect(looksLikeTarget('中文内容测试', 'zh-CN')).toBe(true);
    expect(looksLikeTarget('こんにちは', 'zh-CN')).toBe(false);
    expect(looksLikeTarget('Привет мир', 'ru')).toBe(true);
    expect(looksLikeTarget('12,000 → 34%', 'ko')).toBe(true);
    // Latin targets are left to the model
    expect(looksLikeTarget('Hello there', 'en')).toBe(false);
  });
});

describe('text batch parsing', () => {
  it('reads plain, fenced and wrapped JSON arrays', () => {
    expect(parseTextBatch('["가", "나"]', 2)).toEqual(['가', '나']);
    expect(parseTextBatch('Sure!\n```json\n["가", "나",]\n```', 2)).toEqual(['가', '나']);
    expect(parseTextBatch('{"translations": ["가", "나"]}', 2)).toEqual(['가', '나']);
    expect(parseTextBatch('[{"translation":"가"},{"text":"나"}]', 2)).toEqual(['가', '나']);
    expect(parseTextBatch('{"1":"가","2":"나"}', 2)).toEqual(['가', '나']);
  });

  it('reads numbered lines and single plain answers', () => {
    expect(parseTextBatch('1. 가\n2) 나', 2)).toEqual(['가', '나']);
    expect(parseTextBatch('"안녕"', 1)).toEqual(['안녕']);
  });

  it('rejects a reply that does not line up', () => {
    expect(parseTextBatch('["가"]', 2)).toBeNull();
    expect(parseTextBatch('nothing useful', 3)).toBeNull();
  });

  it('finds JSON after chatter with brackets in it', () => {
    expect(extractJson('Here [note]: ["a","b"]')).toEqual(['a', 'b']);
  });

  it('repairs mismatched and missing brackets', () => {
    // Gemma 4 closed the item with "]" instead of "}".
    expect(extractJson('{"items":[{"box":[282,440,700,499],"text":"明日","tr":"내일"]}]}')).toEqual({ items: [{ box: [282, 440, 700, 499], text: '明日', tr: '내일' }] });
    // Cut off by the token limit.
    expect(extractJson('{"items":[{"box":[1,2,3,4],"tr":"가"},{"box":[5,6')).toEqual({ items: [{ box: [1, 2, 3, 4], tr: '가' }, { box: [5, 6] }] });
    expect(extractJson('["가", "나')).toEqual(['가', '나']);
    // Brackets inside strings are left alone.
    expect(repairJson('{"a":"x]}y"}')).toBe('{"a":"x]}y"}');
  });

  it('mentions tags only in translation-only mode, and the glossary', () => {
    expect(textSystemPrompt({ target: 'ko' })).not.toContain('<t1>');
    const p = textSystemPrompt({ target: 'ko', markers: true, glossary: 'Luffy = 루피\n# comment' });
    expect(p).toContain('<t1>');
    expect(p).toContain('Korean');
    expect(p).toContain('Luffy = 루피');
    expect(p).not.toContain('# comment');
  });
});

describe('tagged segments', () => {
  it('round-trips and allows reordering', () => {
    expect(markSegments(['Click ', 'here', ' to go.'])).toBe('<t1>Click </t1><t2>here</t2><t3> to go.</t3>');
    expect(unmarkSegments('<t3>가려면 </t3><t2>여기</t2><t1>를 누르세요.</t1>', 3)).toEqual(['를 누르세요.', '여기', '가려면 ']);
  });

  it('keeps text outside tags with a neighbouring piece', () => {
    expect(unmarkSegments('먼저 <t1>A</t1> 그리고 <t2>B</t2>!', 2)).toEqual(['먼저 A 그리고 ', 'B!']);
  });

  it('returns null when the model dropped every tag', () => {
    expect(unmarkSegments('그냥 번역', 2)).toBeNull();
  });
});

describe('image items', () => {
  it('reads boxes under several key names', () => {
    const items = parseImageItems(
      '```json\n{"items":[{"box":[100,200,300,400],"text":"こんにちは","tr":"안녕"},{"bbox_2d":["10","20","30","40"],"label":"やあ","translation":"야"},{"bbox":{"x":1,"y":2,"width":3,"height":4},"text":"x"}]}\n```',
    );
    expect(items).toEqual([
      { box: [100, 200, 300, 400], text: 'こんにちは', tr: '안녕' },
      { box: [10, 20, 30, 40], text: 'やあ', tr: '야' },
      { box: [1, 2, 4, 6], text: 'x', tr: 'x' },
    ]);
    expect(parseImageItems('{"items":[]}')).toEqual([]);
    expect(parseImageItems('no json')).toBeNull();
  });

  it('normalises 0-1000, pixel and fraction boxes', () => {
    const raw = (box: number[]) => [{ box, text: 'a', tr: 'b' }];
    expect(normalizeBoxes(raw([100, 200, 300, 400]), 800, 1200)[0].box).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(normalizeBoxes(raw([80, 240, 400, 1200]), 800, 1200)[0].box).toEqual([0.1, 0.2, 0.5, 1]);
    expect(normalizeBoxes(raw([0.1, 0.2, 0.3, 0.4]), 800, 1200)[0].box).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(normalizeBoxes(raw([80, 240, 400, 600]), 800, 1200, 'pixel')[0].box).toEqual([0.1, 0.2, 0.5, 0.5]);
    // swapped corners, out of range, too small
    expect(normalizeBoxes(raw([300, 400, 100, 1200]), 1000, 1000)[0].box).toEqual([0.1, 0.4, 0.3, 1]);
    expect(normalizeBoxes(raw([100, 100, 101, 500]), 1000, 1000)).toEqual([]);
  });
});

describe('tiles', () => {
  it('keeps ordinary images whole', () => {
    expect(planTiles(800, 1200)).toHaveLength(1);
    expect(planTiles(0, 0)).toHaveLength(1);
  });

  it('splits a long webtoon into overlapping pieces covering it', () => {
    const tiles = planTiles(800, 12000);
    expect(tiles.length).toBeGreaterThan(8);
    expect(tiles[0].y0).toBe(0);
    expect(tiles[tiles.length - 1].y1).toBeCloseTo(1);
    for (let i = 1; i < tiles.length; i++) {
      expect(tiles[i].y0).toBeLessThan(tiles[i - 1].y1); // overlap
      expect(tiles[i].core.y0).toBeCloseTo(tiles[i - 1].core.y1); // cores tile the image exactly
    }
    // each piece is about 1.4× as tall as wide
    expect(((tiles[0].y1 - tiles[0].y0) * 12000) / 800).toBeCloseTo(1.4);
  });

  it('splits wide panoramas sideways', () => {
    const tiles = planTiles(6000, 600);
    expect(tiles.length).toBeGreaterThan(3);
    expect(tiles.every((t) => t.y0 === 0 && t.y1 === 1)).toBe(true);
  });

  it('maps boxes from a piece to the image and keeps core items', () => {
    const [mapped] = toImageSpace([{ box: [0.5, 0.5, 1, 1], text: '', tr: 'x' }], { x0: 0, y0: 0.5, x1: 1, y1: 0.75 });
    expect(mapped.box).toEqual([0.5, 0.625, 1, 0.75]);
    expect(inCore([mapped], { x0: 0, y0: 0.6, x1: 1, y1: 0.7 })).toHaveLength(1);
    expect(inCore([mapped], { x0: 0, y0: 0.7, x1: 1, y1: 0.9 })).toHaveLength(0);
  });

  it('drops duplicates from overlapping reads', () => {
    const a = { box: [0.1, 0.1, 0.3, 0.3] as [number, number, number, number], text: '', tr: 'a' };
    const b = { box: [0.11, 0.1, 0.31, 0.3] as [number, number, number, number], text: '', tr: 'b' };
    const inside = { box: [0.15, 0.15, 0.25, 0.25] as [number, number, number, number], text: '', tr: 'c' };
    const far = { box: [0.6, 0.6, 0.8, 0.8] as [number, number, number, number], text: '', tr: 'd' };
    expect(iou(a.box, a.box)).toBe(1);
    expect(mergeItems([a], [b, inside, far]).map((i) => i.tr)).toEqual(['a', 'd']);
  });

  it('paints boxes in the colour behind the text', () => {
    const w = 100;
    const h = 100;
    const img = (fill: (x: number, y: number) => number[]) => {
      const d = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set([...fill(x, y), 255], (y * w + x) * 4);
      return d;
    };
    // White bubble with a black text bar: white behind dark text, box kept.
    const page = img((x, y) => (y > 45 && y < 55 && x > 35 && x < 65 ? [0, 0, 0] : [255, 255, 255]));
    expect(boxStyle(page, w, h, [0.3, 0.3, 0.7, 0.7])).toEqual({ bg: '#ffffff', fg: '#111111', box: [0.3, 0.3, 0.7, 0.7] });
    // Dark sign: light text on it.
    const dark = img(() => [20, 30, 40]);
    expect(boxStyle(dark, w, h, [0.3, 0.3, 0.7, 0.7])).toMatchObject({ bg: '#141e28', fg: '#ffffff' });
    // A box drawn around a whole white ellipse on a blue panel: white wins and the box shrinks inside the outline.
    const bubble = img((x, y) => (((x - 50) / 30) ** 2 + ((y - 50) / 20) ** 2 <= 1 ? [255, 255, 255] : [200, 210, 230]));
    const s = boxStyle(bubble, w, h, [0.2, 0.3, 0.8, 0.7]);
    expect(s.bg).toBe('#ffffff');
    expect(s.round).toBe(true);
    // Snapped to the ellipse itself (x 20..80 of 100), less 1% padding.
    expect(s.box[0]).toBeGreaterThan(0.195);
    expect(s.box[0]).toBeLessThan(0.215);
    expect(s.box[2]).toBeGreaterThan(0.785);
    expect(s.box[2]).toBeLessThan(0.81);
    // Even when the panel is almost white (the fill can't tell them apart: the corner check does).
    const pale = img((x, y) => (((x - 50) / 30) ** 2 + ((y - 50) / 20) ** 2 <= 1 ? [255, 255, 255] : [233, 238, 245]));
    expect(boxStyle(pale, w, h, [0.2, 0.3, 0.8, 0.7]).round).toBe(true);
    // A bordered caption box is square: it snaps to the inside of its border, no ellipse.
    const caption = img((x, y) => (x < 20 || x > 80 || y < 30 || y > 70 ? [200, 210, 230] : x < 22 || x > 78 || y < 32 || y > 68 ? [0, 0, 0] : [255, 255, 255]));
    const c = boxStyle(caption, w, h, [0.2, 0.3, 0.8, 0.7]);
    expect(c).toMatchObject({ bg: '#ffffff', fg: '#111111', round: false });
    expect(c.box[0]).toBeCloseTo(0.2257, 3);
    // Without any border (text on a plain sign) the model's box is kept as it is.
    const sign = img((x, y) => (y > 45 && y < 55 && x > 35 && x < 65 && x % 4 === 0 ? [0, 0, 0] : [240, 240, 240]));
    expect(boxStyle(sign, w, h, [0.3, 0.4, 0.7, 0.6])).toEqual({ bg: '#f0f0f0', fg: '#111111', box: [0.3, 0.4, 0.7, 0.6] });
  });

  it('snaps a rough box to the speech bubble around it', () => {
    const w = 400;
    const h = 300;
    const d = new Uint8ClampedArray(w * h * 4);
    // Grey panel, white ellipse (cx 200, cy 150, rx 120, ry 70) with a black outline and "text" strokes.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const e = ((x - 200) / 120) ** 2 + ((y - 150) / 70) ** 2;
        const text = Math.abs(y - 150) < 18 && Math.abs(x - 200) < 80 && x % 6 < 2;
        const v = e > 1.06 ? 200 : e > 0.94 ? 0 : text ? 20 : 255;
        d.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
    // The model's box is shifted up by a third of the bubble and too small.
    const rough: [number, number, number, number] = [0.32, 0.3, 0.68, 0.45];
    const b = findBubble(d, w, h, rough)!;
    expect(b.round).toBe(true);
    // Inside the outline: x 80..320 → 0.2..0.8, y 80..220 → 0.27..0.73 (minus the outline and 1% padding).
    expect(b.box[0]).toBeGreaterThan(0.2);
    expect(b.box[0]).toBeLessThan(0.24);
    expect(b.box[2]).toBeGreaterThan(0.76);
    expect(b.box[2]).toBeLessThan(0.8);
    expect(b.box[1]).toBeGreaterThan(0.27);
    expect(b.box[1]).toBeLessThan(0.3);
    expect(b.box[3]).toBeGreaterThan(0.7);
    expect(b.box[3]).toBeLessThan(0.74);
    expect(boxStyle(d, w, h, rough)).toMatchObject({ bg: '#ffffff', round: true, box: b.box });
    // A box that is mostly above the bubble, over a pale sky: the sky leaks out, the bubble is found.
    const sky = new Uint8ClampedArray(d);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (((x - 200) / 120) ** 2 + ((y - 150) / 70) ** 2 > 1.06) sky.set([219, 232, 247, 255], (y * w + x) * 4);
    const above = findBubble(sky, w, h, [0.3, 0.2, 0.7, 0.33])!;
    expect(above.color).toEqual([255, 255, 255]);
    expect(above.box[1]).toBeGreaterThan(0.27);
    // Text on open background (no bubble around it): no snapping.
    const open = new Uint8ClampedArray(w * h * 4).fill(255);
    expect(findBubble(open, w, h, rough)).toBeNull();
    // A small text box inside a big white panel: the panel is not a bubble.
    const panel = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) panel.set(x < 5 || y < 5 || x > w - 6 || y > h - 6 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * w + x) * 4);
    expect(findBubble(panel, w, h, [0.45, 0.45, 0.55, 0.5])).toBeNull();
  });

  it('tells a square caption from a round bubble', () => {
    const w = 200;
    const h = 200;
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const inside = x > 40 && x < 160 && y > 60 && y < 140;
        const border = x >= 36 && x <= 164 && y >= 56 && y <= 144;
        const v = inside ? 255 : border ? 0 : 120;
        d.set([v, v, v, 255], (y * w + x) * 4);
      }
    }
    const b = findBubble(d, w, h, [0.3, 0.35, 0.7, 0.6])!;
    expect(b.round).toBe(false);
    expect(b.box[0]).toBeCloseTo(0.205 + 0.006, 2);
  });

  it('scales down only', () => {
    expect(fitScale(2560, 1440, 1280)).toBe(0.5);
    expect(fitScale(640, 480, 1280)).toBe(1);
  });
});

describe('Chrome-first auto translation routing & per-site overrides', () => {
  afterEach(() => {
    resetChromeTranslators();
    delete (globalThis as any).Translator;
    vi.unstubAllGlobals();
  });

  it('defaults to auto and honors per-site LLM override in TranslateView', () => {
    expect(resolveEngineForHost(undefined, undefined, 'example.com')).toBe('auto');
    expect(resolveEngineForHost('auto', { 'manga.example': 'llm' }, 'manga.example')).toBe('llm');
    expect(resolveEngineForHost('auto', { 'manga.example': 'llm' }, 'news.example')).toBe('auto');

    const normalized = normalizeSettings({
      ...DEFAULT_SETTINGS,
      translate: { engine: 'auto', sites: { 'manga.example': { text: true, engine: 'llm' } } },
    });
    expect(normalized.translate?.engine).toBe('auto');
    expect(normalized.translate?.sites?.['manga.example']?.engine).toBe('llm');
    expect(translateView(normalized).siteEngines).toEqual({ 'manga.example': 'llm' });
  });

  it('flags mixed-language or low-confidence paragraphs for LLM routing', () => {
    expect(isMixedOrUncertain([{ language: 'en', percentage: 98 }], true)).toBe(false);
    expect(isMixedOrUncertain([{ language: 'en', percentage: 65 }, { language: 'ja', percentage: 35 }], true)).toBe(true);
    // Unreliable guess even at 100% byte share must route to LLM.
    expect(isMixedOrUncertain([{ language: 'en', percentage: 100 }], false)).toBe(true);
    // Low top share (60% en + 40% und) must route to LLM.
    expect(isMixedOrUncertain([{ language: 'en', percentage: 60 }, { language: 'und', percentage: 40 }], true)).toBe(true);
    expect(isMixedOrUncertain([{ language: 'und', percentage: 100 }], false)).toBe(true);
  });

  it('uses Chrome 138+ LanguageDetector confidence scores when available', async () => {
    (globalThis as any).LanguageDetector = {
      availability: async () => 'available',
      create: async () => ({
        detect: async (s: string) =>
          s.includes('mixed')
            ? [
                { detectedLanguage: 'en', confidence: 0.65 },
                { detectedLanguage: 'ja', confidence: 0.3 },
              ]
            : [{ detectedLanguage: 'en', confidence: 0.95 }],
      }),
    };
    (globalThis as any).Translator = {
      availability: async () => 'available',
      create: async () => ({ translate: async (s: string) => `[CHROME-KO] ${s}` }),
    };
    try {
      const res = await chromeTranslate(['Pure English sentence', 'mixed English 日本語'], 'ko', { strictMixed: true });
      expect(res).toEqual(['[CHROME-KO] Pure English sentence', undefined]);
    } finally {
      delete (globalThis as any).LanguageDetector;
    }
  });

  it('routes supported single-language paragraphs to Chrome and unsupported/mixed ones to LLM (undefined)', async () => {
    const detectMap: Record<string, { isReliable: boolean; languages: { language: string; percentage: number }[] }> = {
      'Hello world': { isReliable: true, languages: [{ language: 'en', percentage: 100 }] },
      'Hello こんにちは mixed text': {
        isReliable: true,
        languages: [
          { language: 'en', percentage: 55 },
          { language: 'ja', percentage: 45 },
        ],
      },
      'Bonjour le monde': { isReliable: true, languages: [{ language: 'fr', percentage: 100 }] },
    };
    vi.stubGlobal('chrome', {
      i18n: {
        detectLanguage: (text: string, cb: (r: any) => void) => cb(detectMap[text] ?? { isReliable: false, languages: [] }),
      },
    });
    (globalThis as any).Translator = {
      availability: async ({ sourceLanguage, targetLanguage }: { sourceLanguage: string; targetLanguage: string }) =>
        sourceLanguage === 'en' && targetLanguage === 'ko' ? 'available' : 'downloadable',
      create: async () => ({ translate: async (s: string) => `[CHROME-KO] ${s}` }),
    };

    const res = await chromeTranslate(['Hello world', 'Hello こんにちは mixed text', 'Bonjour le monde'], 'ko', { strictMixed: true });
    expect(res).toEqual(['[CHROME-KO] Hello world', undefined, undefined]);
  });

  it('evicts null/failed Translator and LanguageDetector cache entries so packs downloaded later are used (M5)', async () => {
    let detectorReady = false;
    let frReady = false;

    (globalThis as any).LanguageDetector = {
      availability: async () => (detectorReady ? 'available' : 'downloadable'),
      create: async () => ({
        detect: async () => [{ detectedLanguage: 'fr', confidence: 0.99 }],
      }),
    };
    (globalThis as any).Translator = {
      availability: async ({ sourceLanguage, targetLanguage }: { sourceLanguage: string; targetLanguage: string }) =>
        sourceLanguage === 'fr' && targetLanguage === 'ko' && frReady ? 'available' : 'downloadable',
      create: async () => ({ translate: async (s: string) => `[CHROME-FR-KO] ${s}` }),
    };
    vi.stubGlobal('chrome', {
      i18n: {
        detectLanguage: (_text: string, cb: (r: any) => void) => cb({ isReliable: false, languages: [] }),
      },
    });

    // First attempt while both LanguageDetector and fr->ko Translator are still downloadable
    const first = await chromeTranslate(['Bonjour le monde'], 'ko', { strictMixed: true });
    expect(first).toEqual([undefined]);

    // Later the user finishes downloading both models; without calling resetChromeTranslators(), the next call must succeed
    detectorReady = true;
    frReady = true;
    const second = await chromeTranslate(['Bonjour le monde'], 'ko', { strictMixed: true });
    expect(second).toEqual(['[CHROME-FR-KO] Bonjour le monde']);
    delete (globalThis as any).LanguageDetector;
  });
});

it('preserves prose footnotes while accepting a complete numeric translation', () => {
  expect(parseTextBatch('기록에 따르면[1] 사실입니다.', 1)).toEqual(['기록에 따르면[1] 사실입니다.']);
  expect(parseTextBatch('[20]', 1)).toEqual(['20']);
  expect(parseTextBatch('See [1,2]', 2)).toBeNull();
});

it('accepts complete numeric and mixed JSON batches but rejects citation lists in prose', () => {
  expect(parseTextBatch('[20,30]', 2)).toEqual(['20', '30']);
  expect(parseTextBatch('["번역",20]', 2)).toEqual(['번역', '20']);
  expect(parseTextBatch('```json\n{"texts":[0,"zero"]}\n```', 2)).toEqual(['0', 'zero']);
  expect(parseTextBatch('See references [20,30].', 2)).toBeNull();
  expect(parseTextBatch('See references [20,30].', 1)).toEqual(['See references [20,30].']);
});
