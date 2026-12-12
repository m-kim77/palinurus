import { describe, expect, it, vi } from 'vitest';

// images.ts hides credentials with network.ts's redactUrl; that module touches chrome.debugger when it loads.
vi.hoisted(() => {
  (globalThis as { chrome?: unknown }).chrome = { debugger: { onEvent: { addListener: () => {} }, onDetach: { addListener: () => {} } } };
});
import { clampInt, listImagesArgs, loadAllArgs, searchArgs, viewImageIds } from '../../src/lib/read/limits';
import { addedPreview, collectedText, emptyCollected, loadAllSummary, mergeText, stopReason } from '../../src/lib/read/collect';
import { compilePattern, formatSearch, searchText } from '../../src/lib/read/search';
import { buildImageList, formatImageLine, formatImageList, shortDataUrl, type RawImage } from '../../src/lib/read/images';
import { cellOrigin, fitInCell, sheetLayout } from '../../src/lib/read/sheet';

describe('read bundle arguments', () => {
  it('clamp out-of-range values instead of failing, and fall back on unreadable ones', () => {
    expect(clampInt(500, 20, 1, 60)).toBe(60);
    expect(clampInt(-3, 20, 1, 60)).toBe(1);
    expect(clampInt('7', 20, 1, 60)).toBe(7);
    expect(clampInt('abc', 20, 1, 60)).toBe(20);
    expect(clampInt(undefined, 20, 1, 60)).toBe(20);
    expect(clampInt(2.6, 20, 1, 60)).toBe(3);
  });

  it('give each tool its defaults and caps', () => {
    expect(loadAllArgs({})).toMatchObject({ maxRounds: 20, maxSeconds: 30 });
    expect(loadAllArgs({ max_rounds: 999, max_seconds: 999 })).toMatchObject({ maxRounds: 60, maxSeconds: 120 });
    expect(searchArgs({ query: 'x' })).toEqual({ query: 'x', regex: false, context: 1, maxMatches: 20 });
    expect(searchArgs({ query: 'x', regex: true, context: 9, max_matches: 1000 })).toMatchObject({ regex: true, context: 5, maxMatches: 100 });
    expect(listImagesArgs({})).toEqual({ minSize: 50, offset: 0, limit: 50, inViewOnly: false });
    expect(listImagesArgs({ limit: 5000, offset: -2, in_view_only: true })).toEqual({ minSize: 50, offset: 0, limit: 200, inViewOnly: true });
  });

  it('read view_images ids in any spelling, once each', () => {
    expect(viewImageIds(['i1', '2', ' I3 ', 'i1', 'x', 'i'])).toEqual(['i1', 'i2', 'i3']);
    expect(viewImageIds('i4, i5 i6')).toEqual(['i4', 'i5', 'i6']);
    expect(viewImageIds(undefined)).toEqual([]);
  });
});

describe('collected text', () => {
  const merged = (...steps: string[]) => collectedText(steps.reduce((c, t) => mergeText(c, t), emptyCollected()));

  it('appends what follows the overlap with what was collected, without changing the earlier collection', () => {
    const a = mergeText(emptyCollected(), 'Header\nItem 1\nItem 2');
    const b = mergeText(a, 'Item 1\nItem 2\nItem 3\n\n  \nItem 4');
    expect(collectedText(a)).toBe('Header\nItem 1\nItem 2');
    expect(collectedText(b)).toBe('Header\nItem 1\nItem 2\nItem 3\nItem 4');
  });

  it('keeps items a virtualized list removed from the page once they were seen', () => {
    // Each step shows the rows in view, overlapping the step before by a couple of rows; the title stays on top.
    expect(merged('Title\nRow 1\nRow 2\nRow 3', 'Title\nRow 2\nRow 3\nRow 4\nRow 5', 'Title\nRow 4\nRow 5\nRow 6').split('\n')).toEqual(['Title', 'Row 1', 'Row 2', 'Row 3', 'Row 4', 'Row 5', 'Row 6']);
  });

  it('keeps values that repeat across rows, so the rows still line up', () => {
    const rows = ['Alice', 'Active', 'Bob', 'Active', 'Carol', 'Idle', 'Dan', 'Active', 'Eve', 'Active'];
    const text = merged(rows.slice(0, 4).join('\n'), rows.slice(2, 8).join('\n'), rows.slice(6).join('\n'));
    expect(text.split('\n')).toEqual(rows);
  });

  it('keeps lines that repeat inside one step', () => {
    expect(merged('Like\nLike\nLike')).toBe('Like\nLike\nLike');
  });

  it('adds nothing for text that lies wholly inside what was collected', () => {
    const c = mergeText(emptyCollected(), 'A\nB\nC\nD');
    expect(mergeText(c, 'B\nC')).toBe(c);
  });

  it('ends equal to the final text of a page that only grows, footer included', () => {
    const page = (n: number) => ['Feed', ...Array.from({ length: n }, (_, i) => `Item ${i + 1}`), 'Load more', '© 2026'].join('\n');
    expect(merged(page(10), page(20), page(20), page(35))).toBe(page(35));
  });

  it('appends the whole new text when it does not overlap (the list jumped more than a screen)', () => {
    expect(merged('Row 1\nRow 2\nRow 3', 'Row 9\nRow 10')).toBe('Row 1\nRow 2\nRow 3\nRow 9\nRow 10');
  });

  it('counts its characters as the joined text does', () => {
    const c = mergeText(mergeText(emptyCollected(), 'ab\ncd'), 'cd\nefg');
    expect(c.chars).toBe(collectedText(c).length);
  });

  it('previews only what was added since the start', () => {
    const before = 'Header\nItem 1\nLoad more';
    const after = mergeText(mergeText(emptyCollected(), before), 'Header\nItem 1\nItem 2\nItem 3\nLoad more');
    expect(addedPreview(before, after, 500)).toBe('Item 2\nItem 3');
    expect(addedPreview(before, after, 4)).toBe('Item…');
    expect(addedPreview(before, mergeText(emptyCollected(), before), 500)).toBe('');
  });

  it('stops at the end, at the round limit or at the time limit', () => {
    const base = { rounds: 3, maxRounds: 20, elapsedMs: 1000, maxMs: 30_000, stable: 0 };
    expect(stopReason(base)).toBeUndefined();
    expect(stopReason({ ...base, stable: 2 })).toBe('end reached');
    expect(stopReason({ ...base, rounds: 20 })).toBe('round limit');
    expect(stopReason({ ...base, elapsedMs: 30_000 })).toBe('time limit');
  });

  it('sums a run up without its whole text, and says the page is scrolled to the bottom', () => {
    const text = loadAllSummary({
      rounds: 4,
      reason: 'end reached',
      heightBefore: 1200,
      heightAfter: 9600,
      charsBefore: 300,
      charsAfter: 5000,
      collectedChars: 5200,
      requests: 3,
      added: 'Item 21\nItem 22',
      scroller: 'window',
    });
    expect(text).toContain('4 rounds');
    expect(text).toContain('end reached');
    expect(text).toContain('1200 → 9600');
    expect(text).toContain('300 → 5000');
    expect(text).toContain('3 requests');
    expect(text).toContain('Item 21');
    expect(text).toMatch(/scrolled to the bottom/i);
    expect(text).not.toMatch(/duplicate/i);
  });
});

describe('search_text', () => {
  const text = ['Intro line', 'Price: $10', 'middle', 'Another price: $20', 'end'].join('\n');

  it('finds plain text case-insensitively with offsets, line numbers and context', () => {
    const r = searchText(text, { query: 'PRICE', regex: false, context: 1, maxMatches: 20 });
    if ('error' in r) throw new Error(r.error);
    expect(r.total).toBe(2);
    expect(r.matches.map((m) => m.offset)).toEqual([text.indexOf('Price'), text.indexOf('price')]);
    expect(r.matches[0].line).toBe(2);
    expect(r.matches[0].context).toEqual(['Intro line', 'Price: $10', 'middle']);
    expect(text.slice(r.matches[1].offset, r.matches[1].offset + 5)).toBe('price');
  });

  it('treats regex characters as plain text unless regex is set', () => {
    const plain = searchText(text, { query: '$1', regex: false, context: 0, maxMatches: 20 });
    if ('error' in plain) throw new Error(plain.error);
    expect(plain.total).toBe(1);
    const rx = searchText(text, { query: '\\$\\d+', regex: true, context: 0, maxMatches: 20 });
    if ('error' in rx) throw new Error(rx.error);
    expect(rx.matches.map((m) => m.match)).toEqual(['$10', '$20']);
  });

  it('reports an invalid pattern with its reason', () => {
    const r = compilePattern('a(b', true);
    expect('error' in r && r.error).toMatch(/invalid regular expression/i);
  });

  it('keeps counting after max_matches and says how many there were', () => {
    const many = Array.from({ length: 30 }, (_, i) => `row ${i}`).join('\n');
    const r = searchText(many, { query: 'row', regex: false, context: 0, maxMatches: 5 });
    if ('error' in r) throw new Error(r.error);
    expect(r.matches).toHaveLength(5);
    expect(r.total).toBe(30);
    const out = formatSearch(r, { query: 'row', regex: false, context: 0, maxMatches: 5 }, { collected: false, chars: many.length });
    expect(out).toContain('Showing 5 of 30');
    expect(out).toContain('offset=');
  });

  it('does not loop on a pattern that matches the empty string', () => {
    const r = searchText('abc', { query: 'x*', regex: true, context: 0, maxMatches: 20 });
    if ('error' in r) throw new Error(r.error);
    expect(r.total).toBe(0);
  });

  it('stops at its time budget and says so', () => {
    let clock = 0;
    const many = Array.from({ length: 50 }, () => 'hit').join('\n');
    const r = searchText(many, { query: 'hit', regex: false, context: 0, maxMatches: 100 }, { budgetMs: 10, now: () => (clock += 1) });
    if ('error' in r) throw new Error(r.error);
    expect(r.timedOut).toBe(true);
    expect(r.total).toBeLessThan(50);
    expect(formatSearch(r, { query: 'hit', regex: false, context: 0, maxMatches: 100 }, { collected: false, chars: many.length })).toMatch(/time budget/i);
  });

  it('caps the searched length and says so', () => {
    const r = searchText('a'.repeat(50) + 'needle', { query: 'needle', regex: false, context: 0, maxMatches: 20 }, { maxChars: 40 });
    if ('error' in r) throw new Error(r.error);
    expect(r.total).toBe(0);
    expect(r.truncatedAt).toBe(40);
  });

  it('shortens a very long matching line around the match', () => {
    const long = 'x'.repeat(2000) + 'needle' + 'y'.repeat(2000);
    const r = searchText(long, { query: 'needle', regex: false, context: 0, maxMatches: 20 });
    if ('error' in r) throw new Error(r.error);
    const out = formatSearch(r, { query: 'needle', regex: false, context: 0, maxMatches: 20 }, { collected: true, chars: long.length });
    expect(out).toContain('needle');
    expect(out.length).toBeLessThan(1200);
    expect(out).toMatch(/collected/i);
  });
});

describe('list_images', () => {
  const raw: RawImage[] = [
    { url: 'https://a.test/big.jpg', kind: 'img', w: 400, h: 300, nw: 800, nh: 600, alt: 'Big', link: 'https://a.test/item/1', inView: true },
    { url: 'https://a.test/big.jpg', kind: 'img', w: 100, h: 100, inView: false },
    { url: 'https://a.test/icon.png', kind: 'img', w: 16, h: 16, inView: true },
    { url: 'https://a.test/hero.webp', kind: 'background', w: 1200, h: 400, inView: false },
    { url: 'https://a.test/poster.jpg', kind: 'poster', w: 640, h: 360, alt: 'Clip', inView: true },
  ];

  it('dedupes by URL, skips images smaller than min_size and numbers the rest', () => {
    const list = buildImageList(raw, { minSize: 50, inViewOnly: false });
    expect(list.items.map((i) => [i.id, i.url])).toEqual([
      ['i1', 'https://a.test/big.jpg'],
      ['i2', 'https://a.test/hero.webp'],
      ['i3', 'https://a.test/poster.jpg'],
    ]);
    expect(list.skippedSmall).toBe(1);
    expect(buildImageList(raw, { minSize: 50, inViewOnly: true }).items.map((i) => i.url)).toEqual(['https://a.test/big.jpg', 'https://a.test/poster.jpg']);
  });

  it('prints one line per image with sizes, alt, URL, link and whether it is in view', () => {
    const [first, bg] = buildImageList(raw, { minSize: 50, inViewOnly: false }).items;
    const line = formatImageLine(first);
    expect(line).toMatch(/^i1 /);
    expect(line).toContain('400×300');
    expect(line).toContain('natural 800×600');
    expect(line).toContain('"Big"');
    expect(line).toContain('https://a.test/big.jpg');
    expect(line).toContain('link https://a.test/item/1');
    expect(line).toContain('in view');
    expect(formatImageLine(bg)).toContain('background');
    expect(formatImageLine(bg)).not.toContain('in view');
  });

  it('hides credentials in URLs', () => {
    const [item] = buildImageList([{ url: 'https://a.test/p.jpg?token=abc123&w=2', kind: 'img', w: 200, h: 200, inView: true }], { minSize: 50, inViewOnly: false }).items;
    expect(formatImageLine(item)).not.toContain('abc123');
  });

  it('shortens data: URLs to their type and size', () => {
    const data = `data:image/png;base64,${'A'.repeat(4000)}`;
    expect(shortDataUrl(data)).toBe('data:image/png (2.9KB)');
    expect(shortDataUrl('data:image/svg+xml,%3Csvg%3E%3C/svg%3E')).toMatch(/^data:image\/svg\+xml \(\d+B\)$/);
  });

  it('pages through the list and ends with totals', () => {
    const many: RawImage[] = Array.from({ length: 7 }, (_, i) => ({ url: `https://a.test/${i}.jpg`, kind: 'img', w: 100, h: 100, inView: i < 2 }));
    const list = buildImageList([...many, { url: 'https://a.test/tiny.gif', kind: 'img', w: 1, h: 1, inView: true }], { minSize: 50, inViewOnly: false });
    const out = formatImageList(list, { minSize: 50, offset: 2, limit: 3, inViewOnly: false });
    expect(out).toContain('i3 ');
    expect(out).toContain('i5 ');
    expect(out).not.toContain('i6 ');
    expect(out).toMatch(/shown 3/i);
    expect(out).toMatch(/1 skipped/i);
    expect(out).toMatch(/2 remaining/i);
    expect(out).toContain('offset=5');
  });
});

describe('contact sheet layout', () => {
  it('lays out up to 16 cells of 256 px in a near-square grid under 1568 px', () => {
    expect(sheetLayout(1)).toMatchObject({ cols: 1, rows: 1, cell: 256, width: 256, height: 256 });
    expect(sheetLayout(5)).toMatchObject({ cols: 3, rows: 2, width: 768, height: 512 });
    expect(sheetLayout(16)).toMatchObject({ cols: 4, rows: 4, width: 1024, height: 1024 });
  });

  it('shrinks the cells when the sheet would be longer than its cap', () => {
    const l = sheetLayout(16, { cell: 512, maxSide: 1568 });
    expect(Math.max(l.width, l.height)).toBeLessThanOrEqual(1568);
    expect(l.cell).toBe(392);
  });

  it('places cells row by row and fits each image inside its cell keeping its shape', () => {
    const l = sheetLayout(5);
    expect(cellOrigin(0, l)).toEqual({ x: 0, y: 0 });
    expect(cellOrigin(4, l)).toEqual({ x: 256, y: 256 });
    expect(fitInCell(800, 400, 256)).toEqual({ x: 0, y: 64, w: 256, h: 128 });
    expect(fitInCell(100, 200, 256)).toEqual({ x: 64, y: 0, w: 128, h: 256 });
    expect(fitInCell(0, 0, 256)).toEqual({ x: 0, y: 0, w: 256, h: 256 });
  });
});
