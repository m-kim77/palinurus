import { describe, expect, it } from 'vitest';
import { collectedText, emptyCollected, loadAllSummary, mergeText, mergeTextFront, startRowsDropped, type LoadSummary } from '../../src/lib/read/collect';
import { loadAllArgs } from '../../src/lib/read/limits';
import { remainingMs } from '../../src/lib/read/deadline';

describe('load_all arguments: where it starts and which way it goes', () => {
  it('start where the page is and go down by default', () => {
    expect(loadAllArgs({})).toEqual({ maxRounds: 20, maxSeconds: 30, fromTop: false, direction: 'down' });
  });

  it('read from_top and direction in any spelling a model sends', () => {
    expect(loadAllArgs({ from_top: true })).toMatchObject({ fromTop: true, direction: 'down' });
    expect(loadAllArgs({ from_top: 'true', direction: 'UP' })).toMatchObject({ direction: 'up' });
    expect(loadAllArgs({ direction: 'sideways' })).toMatchObject({ direction: 'down' });
  });

  it('give from_top no meaning when going up', () => {
    expect(loadAllArgs({ from_top: true, direction: 'up' })).toMatchObject({ fromTop: false, direction: 'up' });
  });
});

describe('collected text joined in front (pages that grow upward)', () => {
  const front = (...steps: string[]) => collectedText(steps.reduce((c, t) => mergeTextFront(c, t), emptyCollected()));

  it('puts what precedes the overlap in front of the collection, leaving the earlier collection as it was', () => {
    const a = mergeTextFront(emptyCollected(), 'Msg 5\nMsg 6\nMsg 7');
    const b = mergeTextFront(a, 'Msg 3\nMsg 4\nMsg 5\nMsg 6');
    expect(collectedText(a)).toBe('Msg 5\nMsg 6\nMsg 7');
    expect(collectedText(b)).toBe('Msg 3\nMsg 4\nMsg 5\nMsg 6\nMsg 7');
  });

  it('keeps older messages a chat removed from the page at the bottom once they were seen', () => {
    expect(front('Msg 8\nMsg 9\nMsg 10', 'Msg 6\nMsg 7\nMsg 8\nMsg 9', 'Msg 4\nMsg 5\nMsg 6\nMsg 7', 'Msg 1\nMsg 2\nMsg 3\nMsg 4\nMsg 5').split('\n')).toEqual(
      Array.from({ length: 10 }, (_, i) => `Msg ${i + 1}`),
    );
  });

  it('keeps values that repeat across rows, so the rows still line up', () => {
    const rows = ['Alice', 'read', 'Bob', 'read', 'Carol', 'sent', 'Dan', 'read', 'Eve', 'read'];
    const text = front(rows.slice(6).join('\n'), rows.slice(2, 8).join('\n'), rows.slice(0, 4).join('\n'));
    expect(text.split('\n')).toEqual(rows);
  });

  it('replaces a "Load older" line that comes again above the new rows', () => {
    expect(front('Load older\nMsg 3\nMsg 4', 'Load older\nMsg 1\nMsg 2\nMsg 3\nMsg 4')).toBe('Load older\nMsg 1\nMsg 2\nMsg 3\nMsg 4');
  });

  it('adds nothing for text that lies wholly inside the collection, and puts non-overlapping text in front whole', () => {
    expect(front('A\nB\nC\nD', 'B\nC')).toBe('A\nB\nC\nD');
    expect(front('X\nY', 'P\nQ')).toBe('P\nQ\nX\nY');
  });

  it('counts its characters as the joined text does', () => {
    const c = mergeTextFront(mergeTextFront(emptyCollected(), 'bb\ncc'), 'aa\nbb');
    expect(c.chars).toBe(collectedText(c).length);
  });
});

describe('collected text on a page that shrinks', () => {
  it('never throws text away when the live text gets shorter', () => {
    // A list that keeps only its newest rows: each step shows fewer of the old ones.
    let c = mergeText(emptyCollected(), 'Row 1\nRow 2\nRow 3\nRow 4');
    c = mergeText(c, 'Row 3\nRow 4\nRow 5');
    c = mergeText(c, 'Row 5');
    c = mergeText(c, '');
    expect(collectedText(c)).toBe('Row 1\nRow 2\nRow 3\nRow 4\nRow 5');
  });
});

describe('rows seen at the start that a run no longer shows', () => {
  it('are reported when at least two lines of the starting text are gone', () => {
    expect(startRowsDropped('Title\nRow 40\nRow 41\nRow 42', 'Title\nRow 90\nRow 91')).toBe(true);
  });

  it('are not reported for a page that kept its rows, or for one changed line', () => {
    expect(startRowsDropped('Title\nRow 40\nRow 41', 'Title\nRow 40\nRow 41\nRow 42')).toBe(false);
    expect(startRowsDropped('Title\n3 min ago\nRow 41', 'Title\n4 min ago\nRow 41')).toBe(false);
    expect(startRowsDropped('', 'anything')).toBe(false);
  });
});

describe('load_all summary', () => {
  const base: LoadSummary = { rounds: 3, reason: 'end reached', heightBefore: 1000, heightAfter: 3000, charsBefore: 100, charsAfter: 300, collectedChars: 300, requests: 2, added: 'x', scroller: 'window' };

  it('names from_top when it started below the top and the start rows went away', () => {
    const text = loadAllSummary({ ...base, startTop: 1200, startRowsDropped: true });
    expect(text).toMatch(/started 1200 px below the top/);
    expect(text).toContain('from_top: true');
  });

  it('says nothing of from_top when nothing was lost', () => {
    expect(loadAllSummary({ ...base, startTop: 1200, startRowsDropped: false })).not.toContain('from_top');
    expect(loadAllSummary({ ...base, startTop: 0, startRowsDropped: true })).not.toContain('from_top');
  });

  it('says the page is at the top after loading upward', () => {
    const text = loadAllSummary({ ...base, direction: 'up' });
    expect(text).toMatch(/scrolled to the top/i);
    expect(text).not.toMatch(/to the bottom/);
  });
});

describe('time left before a deadline', () => {
  it('is never negative and never more than the cap', () => {
    expect(remainingMs(1000, 400)).toBe(600);
    expect(remainingMs(1000, 1400)).toBe(0);
    expect(remainingMs(100_000, 0, 5000)).toBe(5000);
  });
});
