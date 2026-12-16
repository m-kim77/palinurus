import type { RiskyOutcome } from '../agent/allow';
import type { AuditEvent } from '../native/audit-queue';

export const RISKY_AUDIT_ACTION = 'risky_action';

/** The audit event for how a risky press by an MCP client ended: decision, kind, site origin, client and rule name; never the button text. */
export function riskyAuditEvent(outcome: RiskyOutcome, client: string): AuditEvent {
  const details: Record<string, string> = { decision: outcome.decision, kind: outcome.kind, client };
  if (outcome.site) details.site = outcome.site;
  if (outcome.rule) details.rule = outcome.rule;
  return { type: 'audit', action: RISKY_AUDIT_ACTION, details };
}
