import { describe, expect, it } from 'vitest';
import { MAX_ITEMS, addNote, csvToLines, firstUrl, parseAllowedActions, parseColumns, parseItems } from '../../src/lib/autopilot/parse';

describe('parseItems', () => {
  it('takes one item per non-empty line', () => {
    expect(parseItems(' https://a.test/1 \n\n두 번째 줄\r\n\t\n')).toEqual({ items: ['https://a.test/1', '두 번째 줄'], dropped: 0 });
  });

  it('stops at the item limit and says how many were left out', () => {
    const text = Array.from({ length: MAX_ITEMS + 3 }, (_, i) => `item ${i}`).join('\n');
    const out = parseItems(text);
    expect(out.items).toHaveLength(MAX_ITEMS);
    expect(out.dropped).toBe(3);
  });
});

describe('csvToLines', () => {
  it('turns each row into one line, cells joined', () => {
    expect(csvToLines('a,b\n1,2\n')).toBe('a | b\n1 | 2');
  });

  it('reads quoted cells with commas, quotes and line breaks', () => {
    expect(csvToLines('"Kim, Ha","say ""hi""","two\nlines"\r\nx,,z')).toBe('Kim, Ha | say "hi" | two lines\nx | z');
  });
});

describe('parseColumns', () => {
  it('reads names split by commas or lines; a trailing ? makes one optional', () => {
    expect(parseColumns('가격, 재고\n비고?')).toEqual([
      { name: '가격', required: true },
      { name: '재고', required: true },
      { name: '비고', required: false },
    ]);
  });

  it('drops repeats and empties', () => {
    expect(parseColumns('price,, Price ,stock').map((c) => c.name)).toEqual(['price', 'stock']);
  });
});

describe('parseAllowedActions', () => {
  it('lower-cases and trims the button names', () => {
    expect(parseAllowedActions(' 삭제, Send \n')).toEqual(['삭제', 'send']);
  });
});

describe('firstUrl', () => {
  it('finds the address in an item line', () => {
    expect(firstUrl('상품 A | https://shop.test/p/1?x=1, 메모')).toBe('https://shop.test/p/1?x=1');
    expect(firstUrl('주소 없음')).toBeUndefined();
    expect(firstUrl('javascript:alert(1)')).toBeUndefined();
  });
});

describe('addNote', () => {
  it('keeps the newest five, each cut to 200 characters, without repeats', () => {
    let notes: string[] = [];
    for (const n of ['a', 'b', 'a', 'c', 'd', 'e', 'f']) notes = addNote(notes, n);
    // A repeated note moves to the newest place.
    expect(notes).toEqual(['a', 'c', 'd', 'e', 'f']);
    expect(addNote([], 'x'.repeat(300))[0]).toHaveLength(200);
    expect(addNote(['a'], '   ')).toEqual(['a']);
  });
});

describe('review fixes', () => {
  it('reads an address without the punctuation that ends the sentence around it', () => {
    expect(firstUrl('see https://x.test/a.')).toBe('https://x.test/a');
    expect(firstUrl('(https://x.test/a?b=1)')).toBe('https://x.test/a?b=1');
    expect(firstUrl('https://x.test/a.html | label')).toBe('https://x.test/a.html');
  });

  it('cuts an item line that is far too long', () => {
    expect(parseItems('x'.repeat(5000)).items[0].length).toBe(1000);
  });

  it('does not let a quote that never closes swallow the rest of a CSV', () => {
    expect(csvToLines('a,"b\nc,d\ne,f').split('\n').length).toBeGreaterThan(1);
  });

  it('drops an allowed button name too short to mean one button', () => {
    expect(parseAllowedActions('a, 삭제, OK, x')).toEqual(['삭제', 'ok']);
  });
});
