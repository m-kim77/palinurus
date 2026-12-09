/**
 * The confirm gate of an autopilot run. Every click on a pay/delete/send control passes through
 * here, as in chat, but nobody is assumed to be watching: unless the user named the control at
 * the start or chose to be asked, the click is refused and the item is left for the user.
 */
import type { ConfirmKind } from '../agent/tools';
import { normalName } from './parse';
import type { RiskyMode } from './types';

export interface AutopilotConfirmOptions {
  risky: RiskyMode;
  /** Names of controls the user allowed at the start, as parseAllowedActions reads them. */
  allowed: readonly string[];
  /** Shows the question in the panel ('ask' mode). */
  ask?: (what: string, kind: ConfirmKind, host?: string) => Promise<boolean>;
  /** Called with the control when a click is refused without asking anyone. */
  onStop: (what: string) => void;
}

/** How the tool layer marks a control reached by key ("Pay (Enter)"). */
const KEY_SUFFIX = / \((?:Enter|Space)\)$/;

export function autopilotConfirm(opts: AutopilotConfirmOptions): (what: string, kind: ConfirmKind, host?: string) => Promise<boolean> {
  return async (what, kind, host) => {
    // A file going to a site, or a script: never part of an unattended run.
    if (kind !== 'click') {
      opts.onStop(what);
      return false;
    }
    // The whole name, not a part of it: the page writes the name, and "삭제" must not allow "계정 삭제".
    const name = normalName(what.replace(KEY_SUFFIX, ''));
    if (opts.allowed.includes(name)) return true;
    if (opts.risky === 'ask' && opts.ask) return opts.ask(what, kind, host);
    opts.onStop(what);
    return false;
  };
}
