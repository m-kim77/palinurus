import { Fragment, useMemo } from 'react';
import { parseMarkdown, type Block, type Inline } from '../../lib/web/markdown';

/** The model's answer with its Markdown rendered (React elements only, never HTML from the text). */
export function Markdown({ text }: { text: string }) {
  const tree = useMemo(() => parseMarkdown(text), [text]);
  return <MdBlocks list={tree} />;
}

function MdBlocks({ list }: { list: Block[] }) {
  return <>{list.map((b, i) => <MdBlock key={i} b={b} />)}</>;
}

function MdBlock({ b }: { b: Block }) {
  switch (b.t) {
    case 'p':
      return <p><MdInline list={b.children} /></p>;
    case 'h': {
      const H = `h${Math.min(b.level + 2, 6)}` as 'h3';
      return <H><MdInline list={b.children} /></H>;
    }
    case 'code':
      return <pre className="md-code" data-lang={b.lang || undefined}><code>{b.text}</code></pre>;
    case 'quote':
      return <blockquote><MdBlocks list={b.children} /></blockquote>;
    case 'hr':
      return <hr />;
    case 'list': {
      const items = b.items.map((it, i) => (
        <li key={i}>
          {/* A one-paragraph item reads as a line, without paragraph spacing. */}
          {it.length === 1 && it[0].t === 'p' ? <MdInline list={it[0].children} /> : <MdBlocks list={it} />}
        </li>
      ));
      return b.ordered ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'table':
      return (
        <div className="md-table">
          <table>
            <thead>
              <tr>{b.head.map((c, k) => <th key={k} style={b.align[k] ? { textAlign: b.align[k] } : undefined}><MdInline list={c} /></th>)}</tr>
            </thead>
            <tbody>
              {b.rows.map((r, i) => (
                <tr key={i}>{r.map((c, k) => <td key={k} style={b.align[k] ? { textAlign: b.align[k] } : undefined}><MdInline list={c} /></td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function MdInline({ list }: { list: Inline[] }) {
  return (
    <>
      {list.map((n, i) => {
        switch (n.t) {
          case 'text':
            return <Fragment key={i}>{n.text}</Fragment>;
          case 'code':
            return <code key={i}>{n.text}</code>;
          case 'link':
            return <a key={i} href={n.url} target="_blank" rel="noreferrer">{n.text}</a>;
          case 'strong':
            return <strong key={i}><MdInline list={n.children} /></strong>;
          case 'em':
            return <em key={i}><MdInline list={n.children} /></em>;
          case 'del':
            return <del key={i}><MdInline list={n.children} /></del>;
        }
      })}
    </>
  );
}
