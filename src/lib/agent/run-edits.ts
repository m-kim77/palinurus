/**
 * Changes to finished automation runs asked for from outside the Automation tab (the storage list in Settings).
 * The tab keeps the runs in memory and writes them back, so it has to make the change itself.
 */
import type { RunRef } from './suites';

export interface RunEdit {
  kind: 'delete-runs' | 'delete-screenshots';
  runs: RunRef[];
}

type Listener = (edit: RunEdit) => void;
const listeners = new Set<Listener>();

export function onRunEdit(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Returns whether anyone was there to apply it. */
export function requestRunEdit(edit: RunEdit): boolean {
  for (const l of listeners) l(edit);
  return listeners.size > 0;
}
