import type { IdentityApprovalRequest, IdentityConfirm, IdentityDecision } from '../lib/identity/fill';
import type { UnlockReason, VaultUnlock } from '../lib/agent/saved-fill';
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
    new Promise<IdentityDecision>((resolve) => {
      if (signal.aborted) return resolve({ choice: 'deny' });
      let hide: (() => void) | undefined;
      const done = (d: IdentityDecision) => {
        setPending(null);
        signal.removeEventListener('abort', onAbort);
        hide?.();
        resolve(d);
      };
      const onAbort = () => done({ choice: 'deny' });
      signal.addEventListener('abort', onAbort);
      setPending({ request, client, answer: done });
      hide = onShown?.(request);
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
  /** true: the vault is open now. false: the user closed the card. */
  answer: (unlocked: boolean) => void;
}

/**
 * fill_identity or fill_saved found the vault locked: shows the password card and waits. A vault that was never
 * set up has nothing to open, so nothing is shown. Stopping the run closes the card.
 */
export function vaultUnlocker(signal: AbortSignal, setPending: (p: UnlockPending | null) => void, client?: string, onShown?: () => () => void, isLocked: () => Promise<boolean> = vaultIsLocked): VaultUnlock {
  return async (why = 'identity', site) => {
    if (signal.aborted || !(await isLocked())) return false;
    return new Promise<boolean>((resolve) => {
      // Stopped while the vault's state was being read: no card.
      if (signal.aborted) return resolve(false);
      let hide: (() => void) | undefined;
      const done = (unlocked: boolean) => {
        setPending(null);
        signal.removeEventListener('abort', onAbort);
        hide?.();
        resolve(unlocked);
      };
      const onAbort = () => done(false);
      signal.addEventListener('abort', onAbort);
      setPending({ why, site, client, answer: done });
      hide = onShown?.();
    });
  };
}

async function vaultIsLocked(): Promise<boolean> {
  return (await getVaultStatus().catch(() => 'empty')) === 'locked';
}
