/** ask_page: the reader calls, one chunk after another, each separate from the chat and with no tools. */
import type { LLMClient } from '../providers/types';
import type { Chunk } from './chunk';
import type { ReadPart } from './format';
import { checkQuotes, locateQuote } from './quotes';
import { readerMessages } from './prompt';
import { parseReaderReply } from './reply';

export interface ReaderUsage {
  calls: number;
  promptTokens: number;
  outputTokens: number;
}

export type ReadOutcome =
  | { ok: true; parts: ReadPart[]; dropped: number; usage: ReaderUsage }
  /** `cause`: the call itself failed (connection, model, context); the caller words it. */
  | { ok: false; error: string; usage: ReaderUsage; stopped?: boolean; cause?: unknown };

export interface ReadOptions {
  client: LLMClient;
  question: string;
  chunks: readonly Chunk[];
  /** Where the chunked text starts in the page text (offset scope), so offsets count from the page start. */
  base: number;
  maxAnswer: number;
  signal?: AbortSignal;
}

const STOPPED = 'Stopped: the run was stopped while the reader model was reading.';

function partOf(chunk: Chunk, base: number, reply: ReturnType<typeof parseReaderReply> & { ok: true }): { part: ReadPart; dropped: number } {
  const at = base + chunk.offset;
  const q = checkQuotes(chunk.text, reply.reply.quotes, at);
  // A passage that is not in the text is dropped like an invented quote: only located ones are passed on.
  const readFully = reply.reply.read_fully.flatMap((f) => {
    const local = locateQuote(chunk.text, f.passage);
    return local < 0 ? [] : [{ passage: f.passage, reason: f.reason, offset: at + local }];
  });
  return { part: { offset: at, length: chunk.text.length, found: reply.reply.found, answer: reply.reply.answer, quotes: q.kept, readFully }, dropped: q.dropped };
}

/** Reads every chunk in order; a reply that is not the fixed shape ends it as an error, nothing of it passed on. */
export async function readChunks(o: ReadOptions): Promise<ReadOutcome> {
  const usage: ReaderUsage = { calls: 0, promptTokens: 0, outputTokens: 0 };
  const parts: ReadPart[] = [];
  let dropped = 0;
  for (const [i, chunk] of o.chunks.entries()) {
    if (o.signal?.aborted) return { ok: false, error: STOPPED, usage, stopped: true };
    let res: Awaited<ReturnType<LLMClient['chat']>>;
    try {
      res = await o.client.chat(readerMessages(o.question, chunk.text, o.base + chunk.offset, o.maxAnswer), [], o.signal);
    } catch (e) {
      return o.signal?.aborted ? { ok: false, error: STOPPED, usage, stopped: true } : { ok: false, error: e instanceof Error ? e.message : String(e), usage, cause: e };
    }
    usage.calls += 1;
    usage.promptTokens += res.promptTokens ?? 0;
    usage.outputTokens += res.outputTokens ?? 0;
    const parsed = parseReaderReply(res.content);
    if (!parsed.ok) {
      const where = o.chunks.length > 1 ? ` to part ${i + 1} of ${o.chunks.length}` : '';
      return { ok: false, error: `The reader model's reply${where} was not in the expected JSON shape (${parsed.error}), so nothing from it is passed on. Try again, choose a stronger reader model in Settings → Model, or read the page with get_page_text.`, usage };
    }
    const p = partOf(chunk, o.base, parsed);
    parts.push(p.part);
    dropped += p.dropped;
  }
  return { ok: true, parts, dropped, usage };
}
