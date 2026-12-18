/**
 * What a failed tool call may say in a diagnosis or an error report (§4.8). A tool's error text is
 * Palinurus's own wording but can echo the page, a file name, an address or a typed value, so it is
 * not passed on: it is mapped to a fixed code, and a message that matches none is left out.
 */
import { normalize } from './sanitize';

export const ERROR_CODES = [
  'unknown-tool',
  'declined',
  'stopped',
  'timeout',
  'not-allowed',
  'no-vision',
  'not-found',
  'invalid-input',
  'unreadable',
  'network',
  'tab',
  'script-error',
  'tool-error',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** In order: the first that matches the start of the message wins. */
const TABLE: ReadonlyArray<readonly [RegExp, ErrorCode]> = [
  [/unknown tool/, 'unknown-tool'],
  [/declined|denied by the user|refused by the user/, 'declined'],
  [/stopped by (?:the )?user|the run was stopped|\bstopped:/, 'stopped'],
  [/timed? ?out|timeout|did not respond in time/, 'timeout'],
  [/turned off|is off\b|disabled|not available|not allowed|only the allowed sites|site limit|not opened|approval|confirmation|permission/, 'not-allowed'],
  [/vision/, 'no-vision'],
  [/no (?:visible )?element|not found|none of|no matching|no request with|no image list|no connection|could not find|cannot find|no such|no files/, 'not-found'],
  [/too large|binary file|cannot read it as|could not be read|not read:|unreadable|no text to read/, 'unreadable'],
  [/needs |requires |takes \d|must be|invalid|expected|missing|non-empty|not a valid/, 'invalid-input'],
  [/failed to fetch|network|econn|enotfound|connection (?:refused|reset)|net::/, 'network'],
  [/\btab\b|\bframe\b|detached|target closed/, 'tab'],
  [/script|javascript|syntaxerror|referenceerror|typeerror|evaluate/, 'script-error'],
  [/exception|failed|could not|cannot|unable/, 'tool-error'],
];

/** Only the start of a message is looked at: what follows is often page text. */
const START_CHARS = 200;

export function errorCode(text: string): ErrorCode | null {
  const start = normalize(text).slice(0, START_CHARS).toLowerCase();
  const body = start.replace(/^\s*error:\s*/, '');
  for (const [re, code] of TABLE) if (re.test(body)) return code;
  return /^\s*error\b/.test(start) ? 'tool-error' : null;
}

/**
 * A failed call's error as the report may show it: a fixed code for a known Palinurus error, or null
 * (left out, and counted by the caller). Nothing else of the message is ever passed on.
 */
export function errorLine(text: string | undefined): string | null {
  if (!text) return null;
  if ((ERROR_CODES as readonly string[]).includes(text)) return text;
  return errorCode(text);
}
