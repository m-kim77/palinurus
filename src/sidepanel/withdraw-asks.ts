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
 * The user's "change" withdraws what the run waits for: approvals are denied, the vault unlock and the
 * CAPTCHA are declined, and a pause the tool asked for is let go so the run goes on with the new task.
 * A pause the user asked for stays theirs. Returns whether a question was voided (the run's report must not count it).
 */
export function withdrawAsks(asks: OpenAsks): boolean {
  const { pending, identityPending, unlockPending, captchaPending, paused } = asks;
  pending?.answer('deny');
  identityPending?.answer({ choice: 'deny' });
  unlockPending?.answer(false);
  captchaPending?.skip();
  if (paused?.source === 'tool') paused.resume();
  return !!(pending || identityPending || unlockPending || captchaPending);
}
