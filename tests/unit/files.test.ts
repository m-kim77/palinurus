import { describe, expect, it } from 'vitest';
import { readTextFile, uniqueNames, type FolderSource } from '../../src/lib/files/store';

const folder = (id: string, name: string, addedAt: number): FolderSource => ({ id, name, kind: 'memory', files: new Map(), permission: 'granted', addedAt });

describe('connected folders', () => {
  it('get distinct names, so a second folder with the same name can be read', () => {
    const named = uniqueNames([folder('a', 'docs', 1), folder('b', 'docs', 2), folder('c', 'Docs', 3), folder('d', 'notes', 4)]);
    expect(named.map((f) => f.name)).toEqual(['docs', 'docs (2)', 'Docs (3)', 'notes']);
    expect(named.map((f) => f.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('reading a text file', () => {
  const text = '한글 abc '.repeat(300_000); // ~2.4M chars, ~3.9MB: several read chunks, multibyte across chunk edges
  const file = new File([text], 'big.log', { type: 'text/plain' });

  it('returns the asked range without reading the whole file first', async () => {
    let read = 0;
    const watched = { size: file.size, name: file.name, slice: (a = 0, b = file.size) => ((read += Math.min(b, file.size) - a), file.slice(a, b)) } as unknown as File;
    const r = await readTextFile(watched, 10, 100);
    expect(r.text).toBe(text.slice(10, 110));
    expect(r.more).toBe(true);
    expect(r.nextOffset).toBe(110);
    expect(r.total).toBeUndefined();
    expect(read).toBeLessThan(file.size / 2);
  });

  it('decodes the same characters as reading it whole, at any offset', async () => {
    const off = 1_500_000;
    const r = await readTextFile(file, off, 5000);
    expect(r.text).toBe(text.slice(off, off + 5000));
    const end = await readTextFile(file, text.length - 50, 100);
    expect(end).toEqual({ text: text.slice(-50), total: text.length, more: false, nextOffset: undefined });
    expect(await readTextFile(new File(['short'], 'a.txt'), 0, 100)).toEqual({ text: 'short', total: 5, more: false, nextOffset: undefined });
  });
});
