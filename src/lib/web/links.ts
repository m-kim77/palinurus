// Clickable links in the AI's plain-text answers (web answers cite their URLs).

export type LinkPart = { text: string } | { text: string; url: string };

export function hasLink(text: string): boolean {
  return /\bhttps?:\/\//.test(text);
}

/** Korean particles and endings that stick to a URL written in a sentence. */
const PARTICLE = /(에서|으로|에는|이다|입니다|이에요|에요|예요|부터|까지|을|를|은|는|의)$/;

/**
 * Where a bare URL written in running text really ends. Our URLs reach the model
 * percent-encoded, so non-ASCII after ASCII is the sentence ("https://example.com에서"); a
 * path segment that starts with Hangul is a decoded address ("…/wiki/파이썬"), minus a
 * particle at its end. A "(" glued to the URL starts a note ("https://www.python.org(영문)"),
 * except Wikipedia's "_(…)".
 */
function urlEnd(raw: string): string {
  const pathStart = raw.indexOf('/', raw.indexOf('//') + 2);
  let end = raw.length;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c.charCodeAt(0) > 0x7f) {
      // Inside a segment that began with non-ASCII, or starting one right after "/" or "_".
      const segStart = raw.lastIndexOf('/', i);
      const seg = raw.slice(segStart + 1, i);
      const decodedSeg = pathStart >= 0 && segStart >= pathStart && (/^[^\x00-\x7f]/.test(seg) || seg === '' || /[_-]$/.test(seg) && /[^\x00-\x7f]/.test(seg));
      if (!decodedSeg) {
        end = i;
        break;
      }
    } else if (c === '(' && i > 0 && !/[_/-]/.test(raw[i - 1])) {
      end = i;
      break;
    }
  }
  let url = raw.slice(0, end);
  if (/[^\x00-\x7f]$/.test(url)) url = url.replace(PARTICLE, '');
  return url;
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
