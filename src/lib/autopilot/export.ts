/** The result table as CSV or Markdown. */
import { t } from '../i18n';
import type { AutopilotItem, AutopilotRun, ItemStatus } from './types';

export function statusText(status: ItemStatus): string {
  const labels: Record<ItemStatus, string> = {
    waiting: t('대기', 'Waiting'),
    running: t('진행 중', 'Running'),
    done: t('완료', 'Done'),
    failed: t('실패', 'Failed'),
    skipped: t('건너뜀', 'Skipped'),
    'needs-check': t('확인 필요', 'Needs a look'),
  };
  return labels[status];
}

function rows(run: AutopilotRun): string[][] {
  const head = [t('항목', 'Item'), t('상태', 'Status'), ...run.columns.map((c) => c.name), t('이유', 'Reason')];
  const body = run.items.map((i: AutopilotItem) => [i.text, statusText(i.status), ...run.columns.map((c) => i.values[c.name] ?? ''), i.reason ?? '']);
  return [head, ...body];
}

/** Values come from web pages: one that starts like a formula would run in a spreadsheet. */
const defuse = (cell: string) => (/^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell);
const quote = (cell: string) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);

export function toCsv(run: AutopilotRun): string {
  return rows(run)
    .map((row) => row.map((cell) => quote(defuse(cell))).join(','))
    .join('\r\n');
}

/** One line, and nothing that turns into a link, an image or a tag where the table is pasted. */
const mdCell = (cell: string) => cell.replace(/\s*\n\s*/g, ' ').replace(/[\\|[\]<>`*_!]/g, '\\$&');

export function toMarkdown(run: AutopilotRun): string {
  const [head, ...body] = rows(run);
  const line = (row: string[]) => `| ${row.map(mdCell).join(' | ')} |`;
  return [`# ${mdCell(run.goal)}`, '', line(head), `| ${head.map(() => '---').join(' | ')} |`, ...body.map(line)].join('\n');
}
