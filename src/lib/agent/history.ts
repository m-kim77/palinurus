import { SNAPSHOT_CLOSE, SNAPSHOT_OPEN } from '../browser/format';
import type { ChatMessage } from '../providers/types';
import { WEB_CLOSE, WEB_OPEN } from '../web/tool';

const SNAP_RE = new RegExp(`${SNAPSHOT_OPEN}[\\s\\S]*?${SNAPSHOT_CLOSE}`, 'g');
export const OLD_SNAPSHOT = `${SNAPSHOT_OPEN}(older snapshot removed — refs from it are no longer valid)${SNAPSHOT_CLOSE}`;

/** Web pages kept whole in the history; older ones are cut to their beginning. */
const KEEP_WEB = 2;
const OLD_WEB_CHARS = 1500;
const WEB_RE = new RegExp(`${WEB_OPEN}([\\s\\S]*?)${WEB_CLOSE}`, 'g');

function trimWeb(content: string) {
  return content.replace(WEB_RE, (whole, inner: string) =>
    inner.length <= OLD_WEB_CHARS + 200 ? whole : `${WEB_OPEN}${inner.slice(0, OLD_WEB_CHARS)}\n…(older web text trimmed; read the page again with web_search if you need it)\n${WEB_CLOSE}`,
  );
}

/**
 * Keeps only the latest page snapshot and the latest screenshot. Older ones
 * are replaced with a placeholder so small local models don't overflow their
 * context and don't act on stale element refs. Web pages read with web_search
 * stay whole for the latest two only.
 */
export function pruneHistory(messages: ChatMessage[]): ChatMessage[] {
  let lastSnap = -1;
  let lastImg = -1;
  const webAt: number[] = [];
  messages.forEach((m, i) => {
    if (m.role !== 'system' && m.content.includes(SNAPSHOT_OPEN)) lastSnap = i;
    if ((m.role === 'tool' || (m.role === 'user' && !m.keepImages)) && m.images?.length) lastImg = i;
    // Page reads only: search result lists are short, and counting them would cut the first
    // page of a search → read → search → read comparison before the answer.
    if (m.role === 'tool' && m.content.startsWith('Web page:') && m.content.includes(WEB_OPEN)) webAt.push(i);
  });
  const oldWeb = new Set(webAt.slice(0, Math.max(0, webAt.length - KEEP_WEB)));
  return messages.map((m, i) => {
    if (m.role === 'system') return m;
    let next: ChatMessage = m;
    if (i < lastSnap && m.content.includes(SNAPSHOT_OPEN)) {
      next = { ...m, content: m.content.replace(SNAP_RE, OLD_SNAPSHOT) };
    }
    if (oldWeb.has(i)) next = { ...next, content: trimWeb(next.content) };
    if (i !== lastImg && (next.role === 'tool' || (next.role === 'user' && !next.keepImages)) && next.images?.length) {
      next = { ...next, images: undefined, content: next.content + '\n(screenshot removed)' };
    }
    return next;
  });
}

/** Accepts 3, "3", "[3]", "ref 3", "e3". */
export function parseRef(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  const m = /(\d+)/.exec(String(v ?? ''));
  if (!m) throw new Error(`Invalid ref ${JSON.stringify(v)} — use the number in [brackets] from the page snapshot.`);
  return Number(m[1]);
}

export function parseBool(v: unknown, dflt: boolean) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  return /^(true|1|yes|y)$/i.test(String(v));
}

/** True when a reply announces an action instead of reporting a result. */
/**
 * The reply asks the user to operate an element by its snapshot number
 * ("[17]번 링크를 클릭하세요", "click [17]"). Users never see those numbers;
 * small models write this when they should have called the tool themselves.
 */
export function delegatesAction(text: string) {
  if (!/\[\d+\]/.test(text)) return false;
  // The number must sit next to an instruction verb ("[17]번 링크를 클릭하세요", "click [17]"),
  // not merely appear in a sentence ("the article [3] says you should select…").
  return (
    /\[\d+\]\s*번?\s*(?:[^\s\[\].!?]{1,15}\s*){0,3}(클릭|누르|눌러|입력|선택|열어|이동)/.test(text) ||
    /\b(click|press|tap|select|type in|type into|open|choose)\b[^.\n\[\]]{0,25}\[\d+\]/i.test(text) ||
    /\[\d+\]\s*(button|link|field|and|then)?\s*(click|press|tap|select|type|open)\b/i.test(text)
  );
}

export function announcesAction(text: string) {
  const t = text.trim().slice(-200);
  // Closing courtesies are not announcements ("Let me know if…", "I'll be here if…").
  if (/(let me know|i'?ll be (here|happy|glad)|feel free|if you need|필요하시면|말씀해 ?주세요|알려 ?주세요)[^.!?。]*[.!?。]?\s*$/i.test(t)) return false;
  return /(하겠습니다|할게요|하겠어요|해볼게요|해 볼게요|이동합니다|클릭합니다|\bI will\b|\bI'll\b|\bLet me\b|\bNext, I\b|\bNow I\b)[^.!?。]*[.!?。]?\s*$/i.test(t);
}
