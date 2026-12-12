/** ask_page: its arguments, checked and clamped. */
import { READER } from './chunk';

export type AskScope = { kind: 'page' } | { kind: 'refs'; refs: number[] } | { kind: 'range'; offset: number; length?: number };

export type AskArgs = { ok: true; question: string; scope: AskScope; maxAnswer: number } | { ok: false; error: string };

const MAX_REFS = 30;
const MAX_QUESTION_CHARS = 2000;

const nonNegInt = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

function refsOf(v: unknown): number[] | undefined {
  if (v == null) return undefined;
  const list = (Array.isArray(v) ? v : [v]).map((x) => nonNegInt(typeof x === 'string' ? x.replace(/[[\]\s]/g, '') : x)).filter((n): n is number => n != null && n > 0);
  return list.length ? [...new Set(list)].slice(0, MAX_REFS) : undefined;
}

export function askArgs(args: Record<string, unknown>): AskArgs {
  const question = typeof args.question === 'string' ? args.question.trim().slice(0, MAX_QUESTION_CHARS) : '';
  if (!question) return { ok: false, error: 'ask_page needs a question.' };
  const refs = refsOf(args.refs);
  const offset = nonNegInt(args.offset);
  const length = nonNegInt(args.length);
  if (args.refs != null && !refs) return { ok: false, error: 'ask_page refs must be element numbers from the latest snapshot.' };
  if (refs && (offset != null || length != null)) return { ok: false, error: 'ask_page takes refs, or offset and length, not both.' };
  const asked = nonNegInt(args.max_answer_chars);
  const maxAnswer = asked && asked > 0 ? Math.min(READER.answerMax, asked) : READER.answerDefault;
  const scope: AskScope = refs ? { kind: 'refs', refs } : offset != null || length != null ? { kind: 'range', offset: offset ?? 0, ...(length ? { length } : {}) } : { kind: 'page' };
  return { ok: true, question, scope, maxAnswer };
}
