import type { IdentityApprovalRequest, IdentityConfirm, IdentityDecision } from '../lib/identity/fill';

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
