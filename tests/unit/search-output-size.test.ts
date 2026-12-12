import { describe, expect, it } from 'vitest';
import { formatSearch, searchText, SEARCH_OUTPUT_CHARS } from '../../src/lib/read/search';
import { readSourceSearchArgs, searchSources, sourceSearchText, SOURCE_LIMITS, SOURCE_OUTPUT_CHARS, type Source } from '../../src/lib/recon/sources';

/** search_text and search_sources stay within what they say they return, however the hits fall. */
const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('search_text output size', () => {
  // 200 long lines, each with a hit: every match's context overlaps the next one's.
  const lines = Array.from({ length: 200 }, (_, i) => `L${i}: hit ${'x'.repeat(300)}`);
  const text = lines.join('\n');
  const args = { query: 'hit', regex: false, context: 5, maxMatches: 100 };

  it('keeps the whole result within its output limit and says how many matches it showed', () => {
    const r = searchText(text, args);
    if ('error' in r) throw new Error(r.error);
    const out = formatSearch(r, args, { collected: false, chars: text.length });
    expect(out.length).toBeLessThanOrEqual(SEARCH_OUTPUT_CHARS + 1000);
    const shown = occurrences(out, ' offset ');
    expect(shown).toBeLessThan(100);
    expect(out).toContain(`Showing ${shown} of 200 matches`);
    expect(out).toMatch(/output limit/);
  });

  it('shows a context line once (and its own match line), not again for every match whose context overlaps it', () => {
    const small = Array.from({ length: 30 }, (_, i) => `row ${i} hit`).join('\n');
    const r = searchText(small, args);
    if ('error' in r) throw new Error(r.error);
    const out = formatSearch(r, args, { collected: false, chars: small.length });
    for (let i = 0; i < 30; i++) expect(occurrences(out, `row ${i} hit`)).toBeGreaterThan(0);
    // Once as context of the matches before it, once as its own match's line; with context 5 it was 11 times.
    expect(occurrences(out, 'row 12 hit')).toBe(2);
    expect(occurrences(out, ' offset ')).toBe(30);
  });
});

describe('search_sources output size', () => {
  const src = (text: string): Source => ({ id: 's1', url: 'https://app.test/main.js', text });
  const args = (over: Record<string, unknown>) => {
    const a = readSourceSearchArgs(over);
    if ('error' in a) throw new Error(a.error);
    return a;
  };

  it('cuts a very long match instead of returning it whole', () => {
    const code = `var blob="${'z'.repeat(1_000_000)}";`;
    const r = searchSources([src(code)], args({ query: '"[^"]*"', regex: true, context: 300 }), { raw: true });
    const out = sourceSearchText(r, { unavailable: [], skipped: 0, scripts: 1 });
    expect(out.length).toBeLessThan(2000);
    expect(r.scripts[0].matches[0].match.length).toBeLessThanOrEqual(SOURCE_LIMITS.matchShownChars + 1);
  });

  it('keeps many close matches with wide context within its output limit, and says not all are shown', () => {
    const code = Array.from({ length: 2000 }, (_, i) => `fetch("/api/${i}")`).join(';');
    const r = searchSources([src(code)], args({ query: 'fetch', context: 300, max_matches: 200 }), { raw: true });
    const out = sourceSearchText(r, { unavailable: [], skipped: 0, scripts: 1 });
    expect(out.length).toBeLessThanOrEqual(SOURCE_OUTPUT_CHARS + 2000);
    expect(r.more).toBe(true);
    expect(out).toMatch(/Not all are shown/);
  });
});
