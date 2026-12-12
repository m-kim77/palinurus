// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { collectHtml } from '../../src/lib/read/injected-html';

function withRefs(...els: Element[]) {
  (window as unknown as { __bp: { refs: WeakRef<Element>[] } }).__bp = { refs: els.map((e) => new WeakRef(e)) };
}

describe('reading elements for get_html on the page', () => {
  it('adds up lengths from the children instead of serializing every level, and they match the page', () => {
    document.body.innerHTML = '<section id="s" class="box"><h2>Title</h2>\n  <ul><li>One</li><li>Two <b>bold</b></li></ul><!-- note --><img src="/a.png" alt=""></section>';
    const section = document.getElementById('s')!;
    withRefs(section);
    const [item] = collectHtml([1], 0, 5);
    expect(item.status).toBe('ok');
    if (item.status !== 'ok') return;
    expect(item.outer).toBe(section.outerHTML.length);
    expect(item.node.inner).toBe(section.innerHTML.length);
    const ul = item.node.children.find((c) => c.kind === 'element' && c.tag === 'ul');
    expect(ul && ul.kind === 'element' ? ul.inner : -1).toBe(section.querySelector('ul')!.innerHTML.length);
  });

  it('measures an element at the depth limit from the page itself', () => {
    document.body.innerHTML = '<div id="d"><p>Deep <i>text</i></p></div>';
    withRefs(document.getElementById('d')!);
    const [item] = collectHtml([1], 0, 0);
    if (item.status !== 'ok') throw new Error('not found');
    expect(item.node.children).toEqual([]);
    expect(item.node.inner).toBe(document.getElementById('d')!.innerHTML.length);
  });

  it('returns a missing ref as missing and a shared ancestor once', () => {
    document.body.innerHTML = '<div id="p"><a id="a">A</a><a id="b">B</a></div>';
    withRefs(document.getElementById('a')!, document.getElementById('b')!);
    const items = collectHtml([1, 2, 7], 1, 2);
    expect(items.map((i) => i.status)).toEqual(['ok', 'same', 'missing']);
  });
});
