import { describe, expect, it } from 'vitest';
import { framesLeftOut } from '../../src/lib/browser/shot-frames';

// A failed load is excused once per error page: a second frame with the same address in its element
// may show another document (a page can move a frame on without changing its src).
describe('frames excused as failed loads', () => {
  const X = 'https://down.test/x';
  const top = (n: number) => [{ path: [], shown: Array.from({ length: n }, (_, index) => ({ index, src: X })) }];

  it('excuses a left-out frame whose address Chrome shows its error page for', () => {
    expect(framesLeftOut(top(1), [X])).toEqual([]);
    expect(framesLeftOut(top(2), [X, X])).toEqual([]);
  });

  it('does not excuse more frames of an address than there are error pages for it', () => {
    expect(framesLeftOut(top(2), [X])).toEqual(['https://down.test', 'https://down.test']);
  });

  it('reports a left-out frame of another address', () => {
    expect(framesLeftOut(top(1), ['https://down.test/y'])).toEqual(['https://down.test']);
    expect(framesLeftOut(top(1))).toEqual(['https://down.test']);
  });
});
