/**
 * Injected with chrome.scripting.executeScript({ func }) and serialized with Function.toString():
 * self-contained, no imports, no references outside its own body. Reads the elements behind snapshot
 * (or find) refs as a tree for get_html; it changes nothing on the page and sends nothing.
 */
import type { HtmlElement, HtmlItem, HtmlNode } from './html-tree';

export function collectHtml(refs: number[], up: number, depth: number): HtmlItem[] {
  /** Nodes read per element; the rest of a list is counted, not read. */
  const NODE_CAP = 3000;
  /** Characters of one text or attribute value sent; its full length is sent too. */
  const VALUE_CAP = 20000;
  const W = window as unknown as { __bp?: { refs?: WeakRef<Element>[] } };
  const list = W.__bp?.refs ?? [];
  const seen = new Map<Element, number>();
  const out: HtmlItem[] = [];
  const parentOf = (e: Element): Element | null => {
    if (e.parentElement) return e.parentElement;
    const root = e.parentNode;
    return root && (root as ShadowRoot).host ? (root as ShadowRoot).host : null;
  };
  const significant = (n: Node) => n.nodeType === 1 || (n.nodeType === 3 && !!n.nodeValue?.trim());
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
    let budget = NODE_CAP;
    const read = (e: Element, level: number): HtmlElement => {
      budget--;
      const kids = Array.from(e.childNodes).filter(significant);
      const node: HtmlElement = {
        kind: 'element',
        tag: e.tagName.toLowerCase(),
        attrs: Array.from(e.attributes).map((a) => ({ name: a.name, value: a.value.slice(0, VALUE_CAP), length: a.value.length })),
        children: [],
        childCount: kids.length,
        inner: e.innerHTML.length,
      };
      if (level >= depth) return node;
      const children: HtmlNode[] = [];
      for (let i = 0; i < kids.length; i++) {
        if (budget <= 0) {
          node.notRead = kids.length - i;
          break;
        }
        const k = kids[i];
        if (k.nodeType === 1) children.push(read(k as Element, level + 1));
        else {
          budget--;
          const t = (k.nodeValue ?? '').replace(/\s+/g, ' ').trim();
          children.push({ kind: 'text', text: t.slice(0, VALUE_CAP), length: t.length });
        }
      }
      node.children = children;
      return node;
    };
    out.push({ ref, status: 'ok', tag: el.tagName.toLowerCase(), outer: el.outerHTML.length, up: moved, docUrl: el.ownerDocument.location?.href ?? location.href, node: read(el, 0) });
  }
  return out;
}
