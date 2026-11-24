// Clickable links in the AI's plain-text answers (web answers cite their URLs).

export type LinkPart = { text: string } | { text: string; url: string };

export function hasLink(text: string): boolean {
  return /\bhttps?:\/\//.test(text);
}

/** Plain text with its http(s) URLs (and Markdown [text](url) links) made clickable. */
export function linkParts(text: string): LinkPart[] {
  const out: LinkPart[] = [];
  // Our URLs reach the model percent-encoded, so a bare URL ends at the first non-ASCII
  // character: Korean particles stick to it ("https://example.com에서").
  // In [text](url) the URL may hold one level of parentheses (Wikipedia's "Python_(language)").
  const re = /\[([^\]\n]{1,200})\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|\bhttps?:\/\/[^\s<>"'`\u0080-\uffff]+/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let raw = m[0];
    let label = m[1];
    let url = m[2];
    if (!url) {
      // Trailing punctuation belongs to the sentence; a closing paren only when it has no partner.
      // "https://www.python.org(영문)": the URL stopped at the Hangul, leaving a dangling "(".
      for (let prev = ''; prev !== raw; ) {
        prev = raw;
        raw = raw.replace(/[.,;:!?*'\]]+$/, '').replace(/[([{]+$/, '');
        while (raw.endsWith(')') && (raw.match(/\(/g)?.length ?? 0) < (raw.match(/\)/g)?.length ?? 0)) raw = raw.slice(0, -1);
      }
      url = raw;
      label = raw;
    }
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: label, url });
    last = m.index + raw.length;
    re.lastIndex = last;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
