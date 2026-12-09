/**
 * Where the practice pages live. The address is on a reserved name that can never resolve
 * (.invalid, RFC 6761); the pages are answered from inside the extension before any request
 * leaves the browser (see session.ts), so the test touches no outside site.
 */
import { getLang } from '../i18n';
import { practiceHtml, type AptitudeTask } from './tasks';

export const PRACTICE_HOST = 'practice.palinurus.invalid';

export function practiceUrl(taskId: string): string {
  return `http://${PRACTICE_HOST}/${taskId}`;
}

export interface PracticeResponse {
  status: 200 | 404;
  html: string;
}

const NOT_FOUND: PracticeResponse = { status: 404, html: '<!doctype html><title>404</title><p>Not found</p>' };

/** The answer to a request for `url` while `task` is the one running. */
export function practiceResponse(url: string, task: AptitudeTask | undefined): PracticeResponse {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return NOT_FOUND;
  }
  if (!task || path !== `/${task.id}`) return NOT_FOUND;
  return { status: 200, html: practiceHtml(task.page, getLang()) };
}

const CHUNK = 0x8000;

/** Base64 of the UTF-8 bytes, as the debugger wants a response body. */
export function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}
