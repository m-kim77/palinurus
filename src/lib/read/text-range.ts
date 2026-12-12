/**
 * Offsets into page text as the read tools take them: never negative, and never inside a character
 * written as two UTF-16 units (an emoji, a rare CJK character), which would show as a broken one.
 */

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** An offset argument: a whole number from 0; anything else (negative, not a number) is 0. */
export function textOffset(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** `at` moved back onto the start of the character it falls in. */
function charStart(text: string, at: number): number {
  return at > 0 && at < text.length && isLow(text.charCodeAt(at)) && isHigh(text.charCodeAt(at - 1)) ? at - 1 : at;
}

/** text[start, end) with both ends on whole characters; `start` says where the slice really begins. */
export function sliceChars(text: string, start: number, end = text.length): { text: string; start: number } {
  const from = charStart(text, Math.max(0, Math.min(start, text.length)));
  const to = Math.max(from, charStart(text, Math.min(end, text.length)));
  return { text: text.slice(from, to), start: from };
}
