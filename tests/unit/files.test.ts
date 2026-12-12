import { describe, expect, it } from 'vitest';
import { foldersToAllow, getFile, isFolderPermissionError, listFiles, readTextFile, uniqueNames, type FolderSource } from '../../src/lib/files/store';

const folder = (id: string, name: string, addedAt: number): FolderSource => ({ id, name, kind: 'memory', files: new Map(), permission: 'granted', addedAt });

describe('connected folders', () => {
  it('get distinct names, so a second folder with the same name can be read', () => {
    const named = uniqueNames([folder('a', 'docs', 1), folder('b', 'docs', 2), folder('c', 'Docs', 3), folder('d', 'notes', 4)]);
    expect(named.map((f) => f.name)).toEqual(['docs', 'docs (2)', 'Docs (3)', 'notes']);
    expect(named.map((f) => f.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('Korean names typed composed but stored decomposed (macOS)', () => {
  const composed = 'Palinurus 폴더';
  const decomposed = composed.normalize('NFD');
  const memoryFolder = (name: string, files: Record<string, File>): FolderSource => ({
    id: 'm', name, kind: 'memory', files: new Map(Object.entries(files)), permission: 'granted', addedAt: 1,
  });

  it('finds a decomposed folder by its composed name, and the reverse', async () => {
    expect(decomposed).not.toBe(composed);
    const image = new File(['x'], '프로필.jpg');
    const files = { [`사진/${'프로필.jpg'.normalize('NFD')}`]: image };

    expect(await getFile([memoryFolder(decomposed, files)], `${composed}/사진/프로필.jpg`)).toBe(image);
    expect(await getFile([memoryFolder(composed, files)], `${decomposed}/사진/프로필.jpg`.normalize('NFD'))).toBe(image);
    expect((await listFiles([memoryFolder(decomposed, files)], composed)).map((e) => e.kind)).toContain('file');
  });

  it('still says which folders exist when none matches', async () => {
    await expect(getFile([memoryFolder(decomposed, {})], 'other/a.jpg')).rejects.toThrow(/is not connected/);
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

describe('a folder Chrome took access back from', () => {
  const locked: FolderSource = { id: 'h', name: 'Blog', kind: 'memory', files: new Map(), permission: 'prompt', addedAt: 1 };

  it('says where the Allow button is: the Folders button under the chat box, not a tab that does not exist', async () => {
    const err = await listFiles([locked], 'Blog').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const text = (err as Error).message;
    expect(text).toContain('Folder "Blog"');
    expect(text).toMatch(/Palinurus side panel/);
    expect(text).toMatch(/Folders/);
    expect(text).toMatch(/call the tool again/);
    expect(text).not.toMatch(/Files tab/);
    expect(isFolderPermissionError(text)).toBe(true);
    expect(isFolderPermissionError('Folder "Blog" is not connected.')).toBe(false);
  });

  it('is listed as one the user has to allow', () => {
    expect(foldersToAllow([locked, folder('a', 'docs', 2)]).map((f) => f.name)).toEqual(['Blog']);
  });
});
