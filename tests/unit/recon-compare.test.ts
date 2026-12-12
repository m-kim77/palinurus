import { describe, expect, it } from 'vitest';
import { compareResponses, comparisonText, similarity } from '../../src/lib/recon/compare';

describe('compareResponses', () => {
  it('reports status, length and the response headers that differ (Date ignored)', () => {
    const c = compareResponses(
      { status: 200, headers: { 'Content-Type': 'application/json', ETag: 'a', Date: 'x', 'X-Old': '1' }, body: '{"a":1}' },
      { status: 403, headers: { 'content-type': 'application/json', etag: 'b', date: 'y', 'X-New': '1' }, body: '{"error":"no"}' },
    );
    expect(c.status).toEqual({ before: 200, after: 403 });
    expect(c.length).toEqual({ before: 7, after: 14 });
    expect(c.headers).toEqual({ added: ['x-new'], removed: ['x-old'], changed: ['etag'] });
  });

  it('compares top-level keys of JSON bodies', () => {
    const c = compareResponses(
      { status: 200, headers: {}, body: '{"id":1,"email":"a@x","name":"A"}' },
      { status: 200, headers: {}, body: '{"id":2,"email":"a@x","admin":true}' },
    );
    expect(c.json).toEqual({ added: ['admin'], removed: ['name'], changed: ['id'] });
    expect(c.text).toBeUndefined();
  });

  it('gives a similarity and the first differing stretch for other bodies', () => {
    const c = compareResponses({ status: 200, headers: {}, body: '<p>Hello Alice, your balance is 10</p>' }, { status: 200, headers: {}, body: '<p>Hello Bob, your balance is 99</p>' });
    expect(c.json).toBeUndefined();
    expect(c.text!.similarity).toBeGreaterThan(0.5);
    expect(c.text!.similarity).toBeLessThan(1);
    expect(c.text!.firstDiff).toMatchObject({ at: 9 });
    expect(c.text!.firstDiff!.before).toContain('Alice');
    expect(c.text!.firstDiff!.after).toContain('Bob');
  });

  it('says the bodies are identical', () => {
    const c = compareResponses({ status: 200, headers: {}, body: 'same' }, { status: 200, headers: {}, body: 'same' });
    expect(c.text).toEqual({ similarity: 1 });
    expect(comparisonText(c)).toContain('bodies identical');
  });

  it('notes a missing original body', () => {
    const c = compareResponses({ status: 200, headers: {}, body: undefined }, { status: 200, headers: {}, body: 'x' });
    expect(comparisonText(c)).toMatch(/original body was not recorded/);
  });
});

describe('similarity', () => {
  it('is 1 for equal text, 0 for nothing in common, and in between otherwise', () => {
    expect(similarity('abcdef', 'abcdef')).toBe(1);
    expect(similarity('aaaa', 'zzzz')).toBe(0);
    const s = similarity('the quick brown fox', 'the quick brown cat');
    expect(s).toBeGreaterThan(0.6);
    expect(s).toBeLessThan(1);
  });
});

describe('comparisonText', () => {
  it('writes one readable block', () => {
    const text = comparisonText(
      compareResponses({ status: 200, headers: { a: '1' }, body: '{"id":1}' }, { status: 200, headers: { a: '2' }, body: '{"id":2}' }),
    );
    expect(text).toContain('status: 200 → 200 (same)');
    expect(text).toContain('response headers that differ: changed a');
    expect(text).toContain('JSON top-level keys: changed id');
  });
});
