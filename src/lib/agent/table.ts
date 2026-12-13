/** Tables the model presents to the user (present_table): normalization and export. */
export interface TableData {
  title?: string;
  columns: string[];
  rows: string[][];
}

const MAX_ROWS = 1000;
const MAX_CELL = 500;

const cell = (v: unknown): string => {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.length > MAX_CELL ? s.slice(0, MAX_CELL - 1) + '…' : s;
};

function maybeJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!/^[[{]/.test(t)) return v;
  try {
    return JSON.parse(t);
  } catch {
    return v;
  }
}

/** Accepts columns as an array or a comma-separated string, rows as arrays or objects (or JSON text of either). */
export function normalizeTable(args: Record<string, unknown>): TableData {
  let cols = maybeJson(args.columns ?? args.headers);
  if (typeof cols === 'string') cols = cols.split(/\s*[,|]\s*/);
  const columns = Array.isArray(cols) ? cols.map(cell).filter(Boolean) : [];
  const raw = maybeJson(args.rows ?? args.data ?? args.items);
  const list = Array.isArray(raw) ? raw.slice(0, MAX_ROWS) : [];
  const rows = list
    .map((r) => {
      const row = maybeJson(r);
      if (Array.isArray(row)) return row.map(cell);
      if (row && typeof row === 'object') {
        const o = row as Record<string, unknown>;
        return columns.map((c, i) => cell(c in o ? o[c] : Object.values(o)[i]));
      }
      return [cell(row)];
    })
    .filter((r) => r.some((c) => c !== ''));
  // Columns inferred from object keys when the model left them out.
  if (!columns.length && list.length && list[0] && typeof list[0] === 'object' && !Array.isArray(list[0])) {
    const keys = Object.keys(list[0] as object);
    return { title: args.title ? cell(args.title) : undefined, columns: keys, rows: list.map((r) => keys.map((k) => cell((r as Record<string, unknown>)[k]))) };
  }
  const width = Math.max(columns.length, ...rows.map((r) => r.length));
  return {
    title: args.title ? cell(args.title) : undefined,
    columns: columns.length ? columns : Array.from({ length: width }, (_, i) => `col${i + 1}`),
    rows: rows.map((r) => (r.length < width ? [...r, ...Array(width - r.length).fill('')] : r.slice(0, width))),
  };
}

export function toCSV(t: TableData): string {
  const esc = (value: string) => {
    const s = /^[=+@\t\r\n-]/.test(value) ? "'" + value : value;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [t.columns, ...t.rows].map((r) => r.map(esc).join(',')).join('\r\n');
}

export function toMarkdownTable(t: TableData): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    ...(t.title ? [`**${t.title}**`, ''] : []),
    `| ${t.columns.map(esc).join(' | ')} |`,
    `|${t.columns.map(() => '---').join('|')}|`,
    ...t.rows.map((r) => `| ${r.map(esc).join(' | ')} |`),
  ].join('\n');
}
