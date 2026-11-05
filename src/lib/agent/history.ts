import { SNAPSHOT_CLOSE, SNAPSHOT_OPEN } from '../browser/format';
import type { ChatMessage } from '../providers/types';

const SNAP_RE = new RegExp(`${SNAPSHOT_OPEN}[\\s\\S]*?${SNAPSHOT_CLOSE}`, 'g');
export const OLD_SNAPSHOT = `${SNAPSHOT_OPEN}(older snapshot removed — refs from it are no longer valid)${SNAPSHOT_CLOSE}`;

/**
 * Keeps only the latest page snapshot and the latest screenshot. Older ones
 * are replaced with a placeholder so small local models don't overflow their
 * context and don't act on stale element refs.
 */
export function pruneHistory(messages: ChatMessage[]): ChatMessage[] {
  let lastSnap = -1;
  let lastImg = -1;
  messages.forEach((m, i) => {
    if (m.role !== 'system' && m.content.includes(SNAPSHOT_OPEN)) lastSnap = i;
    if ((m.role === 'user' || m.role === 'tool') && m.images?.length) lastImg = i;
  });
  return messages.map((m, i) => {
    if (m.role === 'system') return m;
    let next: ChatMessage = m;
    if (i < lastSnap && m.content.includes(SNAPSHOT_OPEN)) {
      next = { ...m, content: m.content.replace(SNAP_RE, OLD_SNAPSHOT) };
    }
    if (i !== lastImg && (next.role === 'user' || next.role === 'tool') && next.images?.length) {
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
  return /\[\d+\]/.test(text) && /클릭|입력|선택|누르|누르세요|이동하려면|\b(click|press|tap|select|type|open)\b/i.test(text);
}

export function announcesAction(text: string) {
  const t = text.trim().slice(-200);
  return /(하겠습니다|할게요|하겠어요|해볼게요|해 볼게요|이동합니다|클릭합니다|\bI will\b|\bI'll\b|\bLet me\b|\bNext, I\b|\bNow I\b)[^.!?。]*[.!?。]?\s*$/i.test(t);
}
