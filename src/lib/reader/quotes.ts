/** ask_page: every quote the reader gives is checked against the text it read. One that is not there is dropped. */

/** The text with whitespace runs as one space, and where each of its characters came from. */
function squeeze(s: string): { text: string; from: number[] } {
  let text = '';
  const from: number[] = [];
  let space = false;
  for (let i = 0; i < s.length; i += 1) {
    if (/\s/.test(s[i])) {
      if (!space && text) {
        text += ' ';
        from.push(i);
      }
      space = true;
      continue;
    }
    text += s[i];
    from.push(i);
    space = false;
  }
  return { text, from };
}

/** Shorter quotes are found almost anywhere, so they show nothing about where an answer comes from. */
export const MIN_QUOTE_CHARS = 5;

/** Where the quote starts in the source, whitespace aside; -1 when it is not there or too short to count. */
export function locateQuote(source: string, quote: string): number {
  const q = squeeze(quote).text.trim();
  if (q.length < MIN_QUOTE_CHARS) return -1;
  const src = squeeze(source);
  const at = src.text.indexOf(q);
  return at < 0 ? -1 : src.from[at];
}

export interface KeptQuote {
  text: string;
  /** Character offset in the page text (get_page_text offset). */
  offset: number;
}

/** The quotes found in `source`, with their offset plus `base`, and how many were not found (or too short). */
export function checkQuotes(source: string, quotes: readonly string[], base: number): { kept: KeptQuote[]; dropped: number } {
  const kept: KeptQuote[] = [];
  let dropped = 0;
  for (const q of quotes) {
    const at = locateQuote(source, q);
    if (at < 0) dropped += 1;
    else kept.push({ text: q, offset: base + at });
  }
  return { kept, dropped };
}
