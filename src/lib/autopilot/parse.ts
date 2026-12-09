/** Reading what the user typed at the start: items, result columns, allowed actions. */
import type { ResultColumn } from './types';

export const MAX_ITEMS = 2000;
export const MAX_COLUMNS = 12;
const MAX_COLUMN_NAME = 40;
export const MAX_NOTES = 5;
export const MAX_NOTE_CHARS = 200;
export const MAX_ITEM_CHARS = 1000;
/** A shorter name would match too many buttons to mean one. */
const MIN_ALLOWED_NAME = 2;

/** One item per non-empty line. */
export function parseItems(text: string): { items: string[]; dropped: number } {
  const all = text
    .split(/\r?\n/)
    .map((line) => line.trim().slice(0, MAX_ITEM_CHARS))
    .filter(Boolean);
  return { items: all.slice(0, MAX_ITEMS), dropped: Math.max(0, all.length - MAX_ITEMS) };
}

/**
 * CSV rows (quotes, doubled quotes and line breaks inside quotes understood). A quote that never
 * closes is read as a plain character, so it cannot swallow the rest of the file into one cell.
 */
function csvRows(text: string, plainFrom = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let openedAt = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && i < plainFrom) {
      quoted = true;
      openedAt = i;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) return csvRows(text, openedAt);
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

/** A CSV file as item lines: one row per line, its cells joined with " | ". */
export function csvToLines(text: string): string {
  return csvRows(text)
    .map((row) =>
      row
        .map((cell) => cell.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' | '),
    )
    .filter(Boolean)
    .join('\n');
}

/** Column names split by commas or lines; "name?" is optional, every other one required. */
export function parseColumns(text: string): ResultColumn[] {
  const seen = new Set<string>();
  const out: ResultColumn[] = [];
  for (const raw of text.split(/[,\n]/)) {
    const trimmed = raw.trim();
    const required = !trimmed.endsWith('?');
    const name = trimmed.replace(/\?$/, '').trim().slice(0, MAX_COLUMN_NAME);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, required });
    if (out.length === MAX_COLUMNS) break;
  }
  return out;
}

/** Names of pay/delete/send controls the user allows for this run. */
export function parseAllowedActions(text: string): string[] {
  return [...new Set(text.split(/[,\n]/).map(normalName).filter((s) => s.length >= MIN_ALLOWED_NAME))];
}

/** A button name as it is compared: lower case, single spaces. */
export const normalName = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase();

/** The first web address in an item line, without the punctuation of the sentence around it. */
export function firstUrl(text: string): string | undefined {
  return /https?:\/\/[^\s|,"'<>]+/i.exec(text)?.[0].replace(/[.;:!?)\]}]+$/, '');
}

/** Notes with one more: the newest five, each cut short, none twice. */
export function addNote(notes: readonly string[], note: string | undefined): string[] {
  const clipped = (note ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
  if (!clipped) return [...notes];
  return [...notes.filter((n) => n !== clipped), clipped].slice(-MAX_NOTES);
}
