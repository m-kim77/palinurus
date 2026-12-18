import type { CaptchaPending } from './captcha-ask';
import type { IdentityPending, UnlockPending } from './identity-ask';
import type { ConfirmChoice } from '../lib/agent/allow';

/** The questions and waits on screen that a change of the task takes back. */
export interface OpenAsks {
  pending: { answer: (c: ConfirmChoice) => void } | null;
  identityPending: IdentityPending | null;
  unlockPending: UnlockPending | null;
  captchaPending: CaptchaPending | null;
  paused: { source: 'user' | 'tool'; resume: (note?: string) => void } | null;
}

/**
 * The user's "change" withdraws what the run waits for: approvals are denied, the vault unlock is withdrawn, the
 * CAPTCHA is skipped, and a pause the tool asked for is let go so the run goes on with the new task.
 * A pause the user asked for stays theirs. Returns whether a question to the user was voided (the run's report must not count it). A skipped CAPTCHA
 * is no declined call, so it does not count.
 */
export function withdrawAsks(asks: OpenAsks): boolean {
  const { pending, identityPending, unlockPending, captchaPending, paused } = asks;
  pending?.answer('deny');
  identityPending?.answer({ choice: 'deny' });
  unlockPending?.answer('withdrawn');
  captchaPending?.skip();
  if (paused?.source === 'tool') paused.resume();
  return !!(pending || identityPending || unlockPending);
}
