/** ask_page: the limits of a reader call, and cutting the text into chunks that fit the reader model. */

export const READER = {
  /** Chunks per ask_page call at most, read one after another. */
  maxChunks: 8,
  /** Below this a chunk is not worth a call: the reader's context is too small. */
  minChunkChars: 1000,
  /** Even a large context gets chunks of at most this many characters (cost and attention). */
  maxChunkChars: 100_000,
  /** Characters per token, low on purpose: Korean and code take more tokens per character than English. */
  charsPerToken: 2,
  /** Tokens kept for the reader's instructions, the question and the reply's JSON around the answer. */
  promptReserveTokens: 1200,
  /** A local OpenAI-compatible server that does not say (LM Studio's default context is 4096). */
  localFallbackTokens: 4096,
  /** A cloud OpenAI-compatible API that does not say. */
  cloudFallbackTokens: 32_768,
  answerDefault: 1500,
  answerMax: 6000,
} as const;

export interface Chunk {
  /** Where the chunk starts in the text it was cut from. */
  offset: number;
  text: string;
}

/** Where to end a chunk that starts at `start`: at a line break in its last fifth, else at the size. */
function chunkEnd(text: string, start: number, size: number): number {
  const hard = Math.min(text.length, start + size);
  if (hard === text.length) return hard;
  const brk = text.lastIndexOf('\n', hard - 1);
  return brk >= start + Math.floor(size * 0.8) ? brk + 1 : hard;
}

/** The text in chunks of at most `chunkChars`, at most `maxChunks` of them; how much they cover of the total. */
export function chunkText(text: string, chunkChars: number, maxChunks: number): { chunks: Chunk[]; readChars: number; total: number } {
  const size = Math.max(1, Math.floor(chunkChars));
  const chunks: Chunk[] = [];
  let at = 0;
  while (at < text.length && chunks.length < maxChunks) {
    const end = chunkEnd(text, at, size);
    chunks.push({ offset: at, text: text.slice(at, end) });
    at = end;
  }
  return { chunks, readChars: at, total: text.length };
}
