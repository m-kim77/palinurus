import { cut as cutMasked, shown, type MaskPolicy, type Masked } from '../mask';

/**
 * Text that appeared and went again while an action ran (toasts, "Saved", alerts in live regions):
 * the snapshot after the action no longer shows it. The page side (injected-brief.ts) records each
 * text and how long it was visible; this turns that into a short section of the action's result.
 */

/** At most this many entries of this many characters; shorter texts than minChars are noise. */
export const BRIEF = { maxEntries: 5, maxChars: 200, minChars: 2 } as const;
/** A watch the extension never stopped ends itself after this long (an action takes far less). */
export const BRIEF_SAFETY_MS = 180_000;

export interface BriefRaw {
  text: string;
  /** How long it was visible. */
  ms: number;
}

interface BriefEntry {
  text: Masked;
  ms: number;
  count: number;
}

function seconds(ms: number): string {
  return ms < 100 ? '<0.1 s' : `${(ms / 1000).toFixed(1)} s`;
}

/** Duplicates merged (longest time kept), short texts dropped, masked before cut, in the order they appeared. */
function entries(raw: BriefRaw[], policy: MaskPolicy): BriefEntry[] {
  const byText = new Map<string, BriefEntry>();
  for (const r of raw) {
    const text = shown('text', r.text.replace(/\s+/g, ' ').trim(), policy);
    if (text.length < BRIEF.minChars) continue;
    const prev = byText.get(text);
    byText.set(text, prev ? { ...prev, ms: Math.max(prev.ms, r.ms), count: prev.count + 1 } : { text, ms: r.ms, count: 1 });
  }
  return [...byText.values()].slice(0, BRIEF.maxEntries);
}

const cut = (s: Masked) => cutMasked(s, BRIEF.maxChars, () => '…');

/** The "Shown briefly during this action:" section, or '' when nothing came and went. */
export function briefSection(raw: BriefRaw[], policy: MaskPolicy): string {
  const list = entries(raw, policy);
  if (!list.length) return '';
  const lines = list.map((e) => `- "${cut(e.text)}" (visible ${seconds(e.ms)}${e.count > 1 ? `, ${e.count} times` : ''})`);
  return ['Shown briefly during this action:', ...lines].join('\n');
}
