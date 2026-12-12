/** ask_page: reading the reader model's reply. Anything but the fixed JSON shape is refused, never passed on. */

export interface ReaderReply {
  found: boolean;
  answer: string;
  /** Short verbatim passages from the text that support the answer. */
  quotes: string[];
  /** Passages the main model should read itself, each with why. */
  read_fully: { passage: string; reason: string }[];
}

export type ReplyParse = { ok: true; reply: ReaderReply } | { ok: false; error: string };

/** As many as the prompt asks for: more would only lengthen the result. */
const MAX_LIST = 5;

/** The JSON object in a reply: the whole reply, a fenced block, or from the first { to the last }. */
function jsonPart(raw: string): string {
  const whole = raw.trim();
  if (whole.startsWith('{') && whole.endsWith('}')) return whole;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fenced) return fenced[1].trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  return start >= 0 && end > start ? raw.slice(start, end + 1) : raw.trim();
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, MAX_LIST) : []);

function readFully(v: unknown): ReaderReply['read_fully'] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is { passage: string; reason: string } => !!x && typeof x === 'object' && typeof x.passage === 'string' && !!x.passage.trim() && typeof x.reason === 'string')
    .slice(0, MAX_LIST)
    .map((x) => ({ passage: x.passage, reason: x.reason }));
}

export function parseReaderReply(raw: string): ReplyParse {
  let data: unknown;
  try {
    data = JSON.parse(jsonPart(raw ?? ''));
  } catch {
    return { ok: false, error: 'the reply is not JSON' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'the reply is not a JSON object' };
  const d = data as Record<string, unknown>;
  if (typeof d.found !== 'boolean') return { ok: false, error: '"found" is missing or not true/false' };
  if (typeof d.answer !== 'string') return { ok: false, error: '"answer" is missing or not text' };
  return { ok: true, reply: { found: d.found, answer: d.answer, quotes: strings(d.quotes), read_fully: readFully(d.read_fully) } };
}
