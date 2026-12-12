/**
 * A Stop (or a cancelled MCP call) while a tool waits: the run ends, and the result says the user
 * stopped it, never that a time limit ran out, that the wait finished, or that the user said no.
 */

/** Thrown where a wait was cut short by Stop. */
export class StoppedByUser extends Error {}

/** What a Stop during an approval question leaves: nothing was done, and nobody said no. */
export function stoppedWhileAsking(what: string): string {
  return `Stopped by the user while the approval for ${what} was waited for; nothing was done. The user did not decline it.`;
}
