import { waitForCard } from './bridge-ask';
import type { IdentityApprovalRequest, IdentityConfirm, IdentityDecision } from '../lib/identity/fill';
import { UnlockWithdrawn, type UnlockReason, type VaultUnlock } from '../lib/agent/saved-fill';
import { getVaultStatus } from '../lib/vault/store';

/** An identity approval waiting for the user's answer. */
export interface IdentityPending {
  request: IdentityApprovalRequest;
  /** MCP: the client that asked. */
  client?: string;
  answer: (d: IdentityDecision) => void;
}

/**
 * Shows the identity approval card and waits for the answer; stopping the run denies.
 * The same shape as the risky-click question, with its own state so the two never mix.
 */
export function identityAsker(signal: AbortSignal, setPending: (p: IdentityPending | null) => void, client?: string, onShown?: (request: IdentityApprovalRequest) => () => void): IdentityConfirm {
  return (request) =>
    waitForCard<IdentityDecision>(signal, { choice: 'deny' }, answer => {
      setPending({ request, client, answer });
      const hide = onShown?.(request);
      return () => { setPending(null); hide?.(); };
    });
}

/** A request to open the locked vault, waiting for the user's password. */
export interface UnlockPending {
  /** What the vault is needed for: identity details, or a saved login. */
  why: UnlockReason;
  /** A saved login: the site it would be filled into. */
  site?: string;
  /** MCP: the client that asked. */
  client?: string;
  /** true: the vault is open now. false: the user closed the card. 'withdrawn': a change of the task took the question back. */
  answer: (unlocked: boolean | 'withdrawn') => void;
}

/**
 * fill_identity or fill_saved found the vault locked: shows the password card and waits. A vault that was never
 * set up has nothing to open, so nothing is shown. Stopping the run closes the card. A saved login's unlock that a
 * change of the task withdrew throws UnlockWithdrawn: that is not the user leaving the vault locked.
 */
export function vaultUnlocker(signal: AbortSignal, setPending: (p: UnlockPending | null) => void, client?: string, onShown?: () => () => void, isLocked: () => Promise<boolean> = vaultIsLocked): VaultUnlock {
  return async (why = 'identity', site) => {
    if (signal.aborted || (why !== 'setup' && !(await isLocked()))) return false;
    const unlocked = await waitForCard<boolean | 'withdrawn'>(signal, false, answer => {
      setPending({ why, site, client, answer });
      const hide = onShown?.();
      return () => { setPending(null); hide?.(); };
    });
    if (unlocked === 'withdrawn') {
      if (why === 'login') throw new UnlockWithdrawn();
      return false;
    }
    return unlocked;
  };
}

async function vaultIsLocked(): Promise<boolean> {
  return (await getVaultStatus().catch(() => 'empty')) === 'locked';
}
