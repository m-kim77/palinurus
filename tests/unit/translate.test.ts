import { describe, expect, it } from 'vitest';
import { defaultTarget, findLanguage, looksLikeTarget, surelyForeign } from '../../src/lib/translate/languages';
import {
  extractJson,
  markSegments,
  normalizeBoxes,
  parseImageItems,
  parseTextBatch,
  textSystemPrompt,
  unmarkSegments,
} from '../../src/lib/translate/prompt';
import { fitScale, inCore, iou, mergeItems, planTiles, sampleColors, toImageSpace } from '../../src/lib/translate/tiles';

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
    expect(surelyForeign('こんにちは', 'en')).toBe(true);
    expect(surelyForeign('Hola amigo', 'en')).toBe(false);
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

  it('samples a bubble colour and picks readable text', () => {
    const w = 20;
    const h = 20;
    const data = new Uint8ClampedArray(w * h * 4).fill(255); // white image
    expect(sampleColors(data, w, h, [0.3, 0.3, 0.7, 0.7])).toEqual({ bg: '#ffffff', fg: '#111111' });
    const dark = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < dark.length; i += 4) dark.set([20, 30, 40, 255], i);
    expect(sampleColors(dark, w, h, [0.3, 0.3, 0.7, 0.7])).toEqual({ bg: '#141e28', fg: '#ffffff' });
  });

  it('scales down only', () => {
    expect(fitScale(2560, 1440, 1280)).toBe(0.5);
    expect(fitScale(640, 480, 1280)).toBe(1);
  });
});
