/**
 * Options of one test case, kept in the case's own text as "@옵션 …" / "@option …" lines
 * so they travel with the .txt export. Suite settings are the default; a case's line overrides them.
 *
 *   @옵션 건너뛰기                         @option skip
 *   @옵션 초기화: 사이트 데이터 비우기 | 없음    @option reset: clear | none
 *   @옵션 시작 주소: https://…              @option start: https://…
 */
import { t } from '../i18n';

export interface CaseOptions {
  /** Left out of a full run. Running the case on its own still works. */
  skip?: boolean;
  /** Overrides the suite's "before each case" reset for this case. */
  reset?: 'none' | 'clear-site-data';
  /** Overrides the suite's start address for this case. */
  startUrl?: string;
}

const OPTION_LINE = /^\s*@(?:옵션|option)(?:\s+(.*))?$/i;
const COMMENT_LINE = /^\s*(#|\/\/)/;
const VAR_LINE = /^\s*@([\w.-]+)\s*=\s*(.*)$/;

export function isOptionLine(line: string): boolean {
  return OPTION_LINE.test(line) && !VAR_LINE.test(line);
}

function webUrl(value: string): string | undefined {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

function readOption(body: string): { options: CaseOptions } | { error: string } {
  const [rawKey, ...valueParts] = body.split(/[:：]/);
  const key = rawKey.trim().toLowerCase();
  const value = valueParts.join(':').trim();
  if (key === '건너뛰기' || key === 'skip') return { options: { skip: true } };
  if (key === '초기화' || key === 'reset') {
    const v = value.toLowerCase();
    if (['없음', 'none'].includes(v)) return { options: { reset: 'none' } };
    if (['사이트 데이터 비우기', '비우기', 'clear', 'clear-site-data'].includes(v)) return { options: { reset: 'clear-site-data' } };
    return { error: t(`@옵션 초기화: "없음" 또는 "사이트 데이터 비우기"를 적으세요.`, `@option reset: write "none" or "clear".`) };
  }
  if (key === '시작 주소' || key === '시작' || key === 'start') {
    // An address written with a {{variable}} is checked once the variable is filled in.
    const url = /\{\{[^}]+\}\}/.test(value) ? value : webUrl(value);
    return url ? { options: { startUrl: url } } : { error: t('@옵션 시작 주소: HTTP(S) 주소를 적으세요.', '@option start: write an HTTP(S) URL.') };
  }
  return { error: t(`알 수 없는 옵션입니다: ${rawKey.trim() || '(빈 줄)'}`, `Unknown option: ${rawKey.trim() || '(empty)'}`) };
}

/** Splits a case's lines into its options and everything else. The first bad option line is reported. */
export function readOptionLines(lines: string[]): { options: CaseOptions; rest: string[]; error?: string } {
  let options: CaseOptions = {};
  let error: string | undefined;
  const rest: string[] = [];
  for (const line of lines) {
    if (!isOptionLine(line)) {
      rest.push(line);
      continue;
    }
    const read = readOption((OPTION_LINE.exec(line)?.[1] ?? '').trim());
    if ('error' in read) error ??= read.error;
    else options = { ...options, ...read.options };
  }
  return { options, rest, error };
}

function optionLines(o: CaseOptions): string[] {
  const prefix = t('@옵션', '@option');
  return [
    ...(o.skip ? [`${prefix} ${t('건너뛰기', 'skip')}`] : []),
    ...(o.reset ? [`${prefix} ${t('초기화', 'reset')}: ${o.reset === 'none' ? t('없음', 'none') : t('사이트 데이터 비우기', 'clear')}`] : []),
    ...(o.startUrl?.trim() ? [`${prefix} ${t('시작 주소', 'start')}: ${o.startUrl.trim()}`] : []),
  ];
}

export interface CaseBlock {
  /** Offsets of the case in the suite text, without the blank lines around it. */
  start: number;
  end: number;
}

/** Windows line endings as plain ones: the option and variable patterns, like parseCases, read LF text. */
export function withLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Where each case sits in the suite text (LF line endings, see withLf): the same blocks parseCases turns into cases, in the same order. */
export function caseBlocks(text: string): CaseBlock[] {
  const blocks: CaseBlock[] = [];
  const separator = /\n[^\S\n]*\n/g;
  let from = 0;
  const push = (start: number, end: number) => {
    const raw = text.slice(start, end);
    const isCase = raw.split('\n').some((l) => l.trim() && !COMMENT_LINE.test(l) && !VAR_LINE.test(l) && !isOptionLine(l));
    if (!isCase) return;
    const lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    blocks.push({ start: start + lead, end: end - trail });
  };
  for (let m = separator.exec(text); m; m = separator.exec(text)) {
    push(from, m.index);
    from = m.index + m[0].length;
    // "\n\n\n": the next separator may start at the newline this one ended on.
    separator.lastIndex = from - 1;
  }
  push(from, text.length);
  return blocks;
}

/** The suite text with the options of case number `index` (0-based) replaced by the given ones. */
export function setCaseOptions(rawText: string, index: number, options: CaseOptions): string {
  const text = withLf(rawText);
  const block = caseBlocks(text)[index];
  if (!block) return text;
  const kept = text
    .slice(block.start, block.end)
    .split('\n')
    .filter((l) => !isOptionLine(l));
  return `${text.slice(0, block.start)}${[...kept, ...optionLines(options)].join('\n')}${text.slice(block.end)}`;
}
