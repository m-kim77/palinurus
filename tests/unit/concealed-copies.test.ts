import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The concealment check runs inside the page (chrome.scripting serializes each function on its own),
 * so it is copied into each injected function. The copies must stay the same.
 */
const FILES = ['src/lib/browser/injected-snapshot.ts', 'src/lib/browser/injected.ts', 'src/lib/identity/injected.ts'];
const START = '// CONCEALED:';
const END = '// CONCEALED end';

function blocks(): string[][] {
  return FILES.flatMap((f) => {
    const lines = readFileSync(f, 'utf8').split('\n').map((l) => l.trim());
    const start = lines.findIndex((l) => l.startsWith(START));
    if (start < 0) throw new Error(`${f}: no CONCEALED block`);
    const end = lines.indexOf(END, start);
    if (end < 0) throw new Error(`${f}: a CONCEALED block without its end line`);
    return [lines.slice(start + 1, end)];
  });
}

describe('the concealment check in injected code', () => {
  it('is the same in every copy (snapshot, find, identity fill)', () => {
    const all = blocks();
    expect(all).toHaveLength(3);
    for (const b of all) expect(b).toEqual(all[0]);
  });
});
