// Clickable links in the AI's plain-text answers (web answers cite their URLs).

export type LinkPart = { text: string } | { text: string; url: string };

export function hasLink(text: string): boolean {
  return /\bhttps?:\/\//.test(text);
}

/** Korean particles and endings written straight after a URL ("…/downloads/로 가세요"). */
const PARTICLES = new Set(
  '로 으로 에 에서 에서도 에서는 에는 으로는 로는 을 를 은 는 이 가 의 와 과 도 만 까지 부터 처럼 보다 라고 이라고 이다 입니다 이에요 예요 에요 인데 이나 나'.split(' '),
);
/** Multi-syllable particles that may be stripped from the end of a decoded Hangul path. */
const LONG_PARTICLE = /(에서도|에서는|으로는|에서|으로|에는|까지|부터|처럼|입니다|이에요|에요|예요)$/;
const NON_ASCII = /[^\x00-\x7f]/;

/** The run of non-ASCII letters starting at i (up to an ASCII character or the end). */
function nonAsciiRun(s: string, i: number): string {
  let j = i;
  while (j < s.length && NON_ASCII.test(s[j])) j++;
  return s.slice(i, j);
}

/**
 * Where a bare URL written in running text really ends. Our URLs reach the model
 * percent-encoded, so non-ASCII glued to ASCII is the sentence ("https://example.com에서");
 * a host label or path segment that starts with Hangul is a decoded address ("한글.kr",
 * "…/wiki/파이썬"), unless the Hangul is just a particle ("…/downloads/로"). A "(" starts a
 * note unless its ")" is followed by more of the URL ("Iron(III)_oxide", "ms644990(v=vs.85).aspx")
 * or it is Wikipedia's "_(…)".
 */
function urlEnd(raw: string): string {
  const hostStart = raw.indexOf('//') + 2;
  let end = raw.length;
  for (let i = hostStart; i < raw.length; i++) {
    const c = raw[i];
    if (NON_ASCII.test(c)) {
      const prev = raw[i - 1];
      const startsLabel = i === hostStart || prev === '/' || prev === '.' || prev === '_' || prev === '-';
      if (!startsLabel || ((prev === '/' || i === hostStart) && PARTICLES.has(nonAsciiRun(raw, i)) && /^[\s]*$/.test(raw.slice(i + nonAsciiRun(raw, i).length, i + nonAsciiRun(raw, i).length + 1)))) {
        end = i;
        break;
      }
      i += nonAsciiRun(raw, i).length - 1;
    } else if (c === '(' && !/[_/-]/.test(raw[i - 1])) {
      const close = raw.indexOf(')', i);
      if (close < 0 || !/^[_\-/.]?[A-Za-z0-9]/.test(raw.slice(close + 1))) {
        end = i;
        break;
      }
      i = close;
    }
  }
  let url = raw.slice(0, end);
  if (NON_ASCII.test(url.slice(-1))) url = url.replace(LONG_PARTICLE, '');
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
