/** Keys the terminal sends to the CLI that need a rule of their own (session-screen §4.2). */

/** What ■ sends: Esc, which makes the CLIs stop what they are doing without ending the CLI itself. Sent once per press. */
export const STOP_KEY = '\x1b';

export interface HelperKey {
  id: string;
  label: string;
  /** What the CLI receives. */
  data: string;
}

/** The session menu's helper keys (Esc, Ctrl+C, Tab, ↑, ↓): for a phone-like keyboard or a key the browser keeps for itself. */
export const HELPER_KEYS: readonly HelperKey[] = [
  { id: 'esc', label: 'Esc', data: '\x1b' },
  { id: 'ctrl-c', label: 'Ctrl+C', data: '\x03' },
  { id: 'tab', label: 'Tab', data: '\t' },
  { id: 'up', label: '↑', data: '\x1b[A' },
  { id: 'down', label: '↓', data: '\x1b[B' },
];

export interface KeyLike {
  type: string;
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/**
 * Ctrl+C copies when text is selected (and then nothing goes to the CLI); with no selection it is
 * left alone, so xterm sends it to the CLI once. Only the key press counts, not its release.
 */
export function copiesOnCtrlC(e: KeyLike, hasSelection: boolean): boolean {
  return hasSelection && e.type === 'keydown' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'c';
}
