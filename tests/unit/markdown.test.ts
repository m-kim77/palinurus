import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, type Block, type Inline } from '../../src/lib/web/markdown';

/** Inline nodes as compact HTML-ish text, for readable expectations. */
function show(list: Inline[]): string {
  return list
    .map((n) => {
      switch (n.t) {
        case 'text':
          return n.text;
        case 'code':
          return `<code>${n.text}</code>`;
        case 'link':
          return `<a ${n.url}>${n.text}</a>`;
        default:
          return `<${n.t}>${show(n.children)}</${n.t}>`;
      }
    })
    .join('');
}

const kinds = (list: Block[]) => list.map((b) => b.t);

describe('parseInline', () => {
  it('renders bold, italic and strike instead of leaving the marks', () => {
    expect(show(parseInline('**굵게**입니다'))).toBe('<strong>굵게</strong>입니다');
    expect(show(parseInline("**'인용'**이에요"))).toBe("<strong>'인용'</strong>이에요");
    expect(show(parseInline('a *b* and _c_ and ~~d~~'))).toBe('a <em>b</em> and <em>c</em> and <del>d</del>');
    expect(show(parseInline('__strong__ ***both***'))).toBe('<strong>strong</strong> <strong><em>both</em></strong>');
    expect(show(parseInline('**바깥 *안쪽* 끝**'))).toBe('<strong>바깥 <em>안쪽</em> 끝</strong>');
  });

  it('leaves arithmetic, snake_case and unclosed marks alone', () => {
    expect(show(parseInline('2 * 3 * 4'))).toBe('2 * 3 * 4');
    expect(show(parseInline('call my_func_name now'))).toBe('call my_func_name now');
    expect(show(parseInline('still **streaming'))).toBe('still **streaming');
    expect(show(parseInline('\\*not italic\\*'))).toBe('*not italic*');
  });

  it('keeps code spans literal', () => {
    expect(show(parseInline('run `a **b** c` now'))).toBe('run <code>a **b** c</code> now');
    expect(show(parseInline('``x ` y``'))).toBe('<code>x ` y</code>');
  });

  it('makes links clickable, also inside bold, without eating URL underscores', () => {
    expect(show(parseInline('see **https://a.com/x_y_z**'))).toBe('see <strong><a https://a.com/x_y_z>https://a.com/x_y_z</a></strong>');
    expect(show(parseInline('[문서](https://a.com/doc) 참고'))).toBe('<a https://a.com/doc>문서</a> 참고');
  });
});

describe('parseMarkdown', () => {
  it('splits headings, paragraphs, lists, quotes, rules and code', () => {
    const md = ['## 요약', '', '첫 줄', '둘째 줄', '- 하나', '- **둘**', '', '1. a', '2. b', '', '> 인용', '', '---', '```js', 'const a = 1 * 2;', '```'].join('\n');
    const b = parseMarkdown(md);
    expect(kinds(b)).toEqual(['h', 'p', 'list', 'list', 'quote', 'hr', 'code']);
    expect(b[0]).toMatchObject({ t: 'h', level: 2 });
    expect(show((b[1] as Extract<Block, { t: 'p' }>).children)).toBe('첫 줄\n둘째 줄');
    const ul = b[2] as Extract<Block, { t: 'list' }>;
    expect(ul.ordered).toBe(false);
    expect(ul.items.map((it) => show((it[0] as Extract<Block, { t: 'p' }>).children))).toEqual(['하나', '<strong>둘</strong>']);
    expect(b[3]).toMatchObject({ t: 'list', ordered: true, start: 1 });
    expect(b[6]).toEqual({ t: 'code', lang: 'js', text: 'const a = 1 * 2;' });
  });

  it('nests indented lists and keeps loose lists together', () => {
    const b = parseMarkdown(['1. 첫째', '   - 하위', '', '2. 둘째', '', '   설명'].join('\n'));
    expect(kinds(b)).toEqual(['list']);
    const ol = b[0] as Extract<Block, { t: 'list' }>;
    expect(ol.items).toHaveLength(2);
    expect(kinds(ol.items[0])).toEqual(['p', 'list']);
    expect(kinds(ol.items[1])).toEqual(['p', 'p']);
  });

  it('starts an ordered list at its first number', () => {
    expect(parseMarkdown('3. c\n4. d')[0]).toMatchObject({ t: 'list', start: 3 });
  });

  it('parses tables with alignment and inline marks', () => {
    const b = parseMarkdown('| 이름 | 값 |\n|:--|--:|\n| **a** | `1|2` |\n| b |');
    const tb = b[0] as Extract<Block, { t: 'table' }>;
    expect(tb.t).toBe('table');
    expect(tb.align).toEqual(['left', 'right']);
    expect(tb.head.map(show)).toEqual(['이름', '값']);
    expect(tb.rows.map((r) => r.map(show))).toEqual([
      ['<strong>a</strong>', '<code>1|2</code>'],
      ['b', ''],
    ]);
  });

  it('shows an unclosed fence as code while the answer streams', () => {
    expect(parseMarkdown('보세요\n```\nline 1')).toEqual([
      { t: 'p', children: [{ t: 'text', text: '보세요' }] },
      { t: 'code', lang: '', text: 'line 1' },
    ]);
  });

  it('treats a lone "*" bullet and "**bold**" line differently', () => {
    expect(kinds(parseMarkdown('* item'))).toEqual(['list']);
    expect(kinds(parseMarkdown('**제목**'))).toEqual(['p']);
  });
});

it('keeps literal backslashes inside inline code only', () => {
  expect(parseInline('`a\\_b\\*c\\\\d`')).toEqual([{ t: 'code', text: 'a\\_b\\*c\\\\d' }]);
  expect(parseInline('\\*')).toEqual([{ t: 'text', text: '*' }]);
});
