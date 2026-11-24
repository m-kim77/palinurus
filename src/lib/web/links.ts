// Clickable links in the AI's plain-text answers (web answers cite their URLs).

export type LinkPart = { text: string } | { text: string; url: string };

export function hasLink(text: string): boolean {
  return /\bhttps?:\/\//.test(text);
}

const NON_ASCII = /[^\x00-\x7f]/;

/**
 * Where a bare URL written in running text really ends. Our URLs reach the model
 * percent-encoded, so non-ASCII in the path is the sentence: Korean particles and endings stick
 * to URLs ("https://example.com/downloads/에서", "…/입니다."), and Japanese brackets too. Only a
 * host label written in Hangul ("https://한글.kr") belongs to the URL. A "(" starts a note
 * unless it is part of the address: Wikipedia's "_(…)", a ")" followed by more of the URL
 * ("Iron(III)_oxide", "(v=vs.85).aspx"), or URL-like contents at the end ("ms644990(v=vs.85)").
 */
function urlEnd(raw: string): string {
  const hostStart = raw.indexOf('//') + 2;
  const hostEnd = raw.slice(hostStart).search(/[/?#]/);
  const pathStart = hostEnd < 0 ? raw.length : hostStart + hostEnd;
  let end = raw.length;
  for (let i = hostStart; i < raw.length; i++) {
    const c = raw[i];
    if (NON_ASCII.test(c)) {
      // A host label that starts with Hangul (an internationalised domain).
      const prev = raw[i - 1];
      if (i < pathStart && (i === hostStart || prev === '.' || NON_ASCII.test(prev))) continue;
      end = i;
      break;
    }
    if (c === '(' && !/[_/-]/.test(raw[i - 1])) {
      const close = raw.indexOf(')', i);
      const inner = close < 0 ? '' : raw.slice(i + 1, close);
      const after = close < 0 ? '' : raw.slice(close + 1);
      const continues = /^[_\-/.]?[A-Za-z0-9]/.test(after);
      const urlLike = !after && /^[\x21-\x7e]+$/.test(inner) && /[=._/,%&]|\d/.test(inner);
      if (close < 0 || !(continues || urlLike)) {
        end = i;
        break;
      }
      i = close;
    }
  }
  const url = raw.slice(0, end);
  // Nothing left of the host: not a link.
  return /^https?:\/\/[^/?#]+/.test(url) ? url : '';
}

/** Plain text with its http(s) URLs (and Markdown [text](url) links) made clickable. */
export function linkParts(text: string): LinkPart[] {
  const out: LinkPart[] = [];
  // In [text](url) the URL may hold one level of parentheses (Wikipedia's "Python_(language)").
  const re = /\[([^\]\n]{1,200})\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|\bhttps?:\/\/[^\s<>"'`]+/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let raw = m[0];
    let label = m[1];
    let url = m[2];
    if (!url) {
      raw = urlEnd(raw);
      if (!raw) continue;
      // Trailing punctuation belongs to the sentence; a closing paren only when it has no partner.
      for (let prev = ''; prev !== raw; ) {
        prev = raw;
        raw = raw.replace(/[.,;:!?*'\]。、，]+$/, '').replace(/[([{]+$/, '');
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
