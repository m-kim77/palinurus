import { describe, expect, it } from 'vitest';
import { normalizeTable, toCSV, toMarkdownTable } from '../../src/lib/agent/table';

describe('present_table normalization', () => {
  it('accepts arrays, objects and JSON strings', () => {
    expect(normalizeTable({ columns: ['a', 'b'], rows: [['1', '2'], ['3']] })).toEqual({ title: undefined, columns: ['a', 'b'], rows: [['1', '2'], ['3', '']] });
    expect(normalizeTable({ columns: 'a, b', rows: [{ a: 1, b: 'x' }] }).rows).toEqual([['1', 'x']]);
    expect(normalizeTable({ columns: '["a","b"]', rows: '[["1","2"]]', title: 'T' })).toEqual({ title: 'T', columns: ['a', 'b'], rows: [['1', '2']] });
    expect(normalizeTable({ rows: [{ name: 'x', n: 2 }] })).toEqual({ title: undefined, columns: ['name', 'n'], rows: [['x', '2']] });
    expect(normalizeTable({ columns: ['a'], rows: [] }).rows).toEqual([]);
  });

  it('exports CSV and Markdown with escaping', () => {
    const t = { title: 'T', columns: ['name', 'note'], rows: [['A, Inc', 'say "hi"'], ['B|C', 'line\nbreak']] };
    expect(toCSV(t)).toBe('name,note\r\n"A, Inc","say ""hi"""\r\nB|C,"line\nbreak"');
    expect(toMarkdownTable(t)).toBe('**T**\n\n| name | note |\n|---|---|\n| A, Inc | say "hi" |\n| B\\|C | line break |');
  });
});

it('protects CSV headers and values from formula interpretation', () => {
  expect(toCSV({ columns: ['=a', '+b', '-2'], rows: [['@c', '\td', '\re']] })).toBe("'=a,'+b,'-2\r\n'@c,'\td,\"'\re\"");
});

it('keeps mixed rows aligned with inferred object keys', () => {
  const rows = [{ a: 1, b: 2 }, null, 'note', '{"b":3}'];
  expect(normalizeTable({ rows }).rows).toEqual([['1', '2'], ['note', ''], ['', '3']]);
});

it('infers keys after empty, null or scalar rows and keeps their order', () => {
  const table = normalizeTable({ rows: [null, {}, 'intro', '{"name":"Kim","n":2}', { n: 3 }] });
  expect(table.columns).toEqual(['name', 'n']);
  expect(table.rows).toEqual([['intro', ''], ['Kim', '2'], ['', '3']]);
  expect(normalizeTable({ rows: [null, { a: 1 }] }).rows).toEqual([['1']]);
});

it('adds missing headers when arrays are wider than inferred or supplied columns', () => {
  for (const table of [
    normalizeTable({ rows: [{ name: 'Kim' }, ['Lee', 2, 3]] }),
    normalizeTable({ columns: ['name'], rows: [['Kim'], ['Lee', 2, 3]] }),
  ]) {
    expect(table.columns).toEqual(['name', 'col2', 'col3']);
    expect(table.rows).toEqual([['Kim', '', ''], ['Lee', '2', '3']]);
    expect(toCSV(table).split('\r\n')[0]).toBe('name,col2,col3');
    expect(toMarkdownTable(table)).toContain('| name | col2 | col3 |');
  }
});
