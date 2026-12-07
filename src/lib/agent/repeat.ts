import type { ToolCall } from '../providers/types';

/** A step seen this many times among the recent ones means the run is going around in circles. */
export const REPEAT_LIMIT = 3;
/** How many recent steps are compared; long enough to catch two or three steps going back and forth. */
export const REPEAT_WINDOW = 8;

export const REPEAT_WARNING =
  'You have now done the same action with the same result several times, so repeating it will not help. Try a different approach, or if you cannot get further, stop and tell the user what is blocking you.';

/** FNV-1a: page snapshots are long, and only their equality matters. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function sortedArgs(args: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]));
}

/** What a step did and what came of it; call ids are left out, as they differ every time. */
export function stepSignature(calls: readonly ToolCall[], results: readonly string[]): string {
  const did = calls.map((c) => `${c.name}${sortedArgs(c.arguments ?? {})}`).join('|');
  return `${did}#${hash(results.join('\u0000'))}`;
}

/** The recent steps with this one added, oldest dropped past the window. */
export function rememberStep(seen: readonly string[], signature: string): readonly string[] {
  return [...seen, signature].slice(-REPEAT_WINDOW);
}

/** True when the latest step has already happened often enough among the recent ones. */
export function isRepeating(seen: readonly string[]): boolean {
  const latest = seen[seen.length - 1];
  if (latest == null) return false;
  return seen.filter((s) => s === latest).length >= REPEAT_LIMIT;
}
