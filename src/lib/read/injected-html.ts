/**
 * Injected with chrome.scripting.executeScript({ func }) and serialized with Function.toString():
 * self-contained, no imports, no references outside its own body. Reads the elements behind snapshot
 * (or find) refs as a tree for get_html; it changes nothing on the page and sends nothing.
 */
import type { HtmlElement, HtmlItem, HtmlNode } from './html-tree';

export function collectHtml(refs: number[], up: number, depth: number): HtmlItem[] {
  /** Nodes read in all, shared by the refs; the rest of a list is counted, not read. */
  const NODE_CAP = 6000;
  /** Characters of one text or attribute value sent; its full length is sent too. */
  const VALUE_CAP = 5000;
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const W = window as unknown as { __bpPersonalEls?: WeakSet<Element>; __bp?: { refs?: WeakRef<Element>[] } };
  const list = W.__bp?.refs ?? [];
  const seen = new Map<Element, number>();
  const out: HtmlItem[] = [];
  let budget = NODE_CAP;
  const parentOf = (e: Element): Element | null => {
    if (e.parentElement) return e.parentElement;
    const root = e.parentNode;
    return root && (root as ShadowRoot).host ? (root as ShadowRoot).host : null;
  };
  const significant = (n: Node) => n.nodeType === 1 || (n.nodeType === 3 && !!n.nodeValue?.trim());
  /** Length of the start and end tags as serialized (escaping aside). */
  const tagsLength = (e: Element): number => {
    let n = e.tagName.length + 2;
    for (const a of Array.from(e.attributes)) n += a.name.length + a.value.length + 4;
    return VOID.has(e.tagName.toLowerCase()) ? n : n + e.tagName.length + 3;
  };
  /**
   * An element as a tree, and the length of its outerHTML. Lengths are added up from the children
   * read, so the page is serialized only where reading stopped, not again at every level.
   */
  const read = (e: Element, level: number): { node: HtmlElement; outer: number } => {
    budget--;
    const kids = Array.from(e.childNodes).filter(significant);
    const node: HtmlElement = {
      kind: 'element',
      tag: e.tagName.toLowerCase(),
      attrs: Array.from(e.attributes).map((a) => ({ name: a.name, value: a.value.slice(0, VALUE_CAP), length: a.value.length })),
      children: [],
      childCount: kids.length,
      inner: 0,
    };
    if (W.__bpPersonalEls?.has(e)) {
      node.attrs = [];
      node.childCount = 0;
      return { node, outer: tagsLength(e) };
    }
    if (level >= depth) {
      node.inner = kids.length ? e.innerHTML.length : 0;
      return { node, outer: tagsLength(e) + node.inner };
    }
    const children: HtmlNode[] = [];
    const sizes = new Map<Node, number>();
    for (let i = 0; i < kids.length; i++) {
      if (budget <= 0) {
        node.notRead = kids.length - i;
        break;
      }
      const k = kids[i];
      if (k.nodeType === 1) {
        const r = read(k as Element, level + 1);
        sizes.set(k, r.outer);
        children.push(r.node);
      } else {
        budget--;
        const t = (k.nodeValue ?? '').replace(/\s+/g, ' ').trim();
        children.push({ kind: 'text', text: t.slice(0, VALUE_CAP), length: t.length });
      }
    }
    node.children = children;
    if (node.notRead) node.inner = e.innerHTML.length;
    else {
      let inner = 0;
      e.childNodes.forEach((c) => {
        inner += sizes.get(c) ?? (c.nodeType === 3 ? (c.nodeValue ?? '').length : c.nodeType === 8 ? (c.nodeValue ?? '').length + 7 : 0);
      });
      node.inner = inner;
    }
    return { node, outer: tagsLength(e) + node.inner };
  };
  for (const ref of refs) {
    let el = list[ref - 1]?.deref();
    if (!el || !el.isConnected) {
      out.push({ ref, status: 'missing' });
      continue;
    }
    let moved = 0;
    for (let p = parentOf(el); p && moved < up; p = parentOf(el)) {
      el = p;
      moved++;
    }
    const first = seen.get(el);
    if (first != null) {
      out.push({ ref, status: 'same', as: first });
      continue;
    }
    seen.set(el, ref);
    const r = read(el, 0);
    out.push({ ref, status: 'ok', tag: el.tagName.toLowerCase(), outer: r.outer, up: moved, docUrl: el.ownerDocument.location?.href ?? location.href, node: r.node });
  }
  return out;
}
