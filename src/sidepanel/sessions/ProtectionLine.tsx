import { t } from '../../lib/i18n';
import type { ProtectionStatus } from '../../lib/native/protocol';
import { protectionMark, protectionTitle } from '../terminal-protection';

/**
 * A CLI session's folder-protection status: 🟢🟠🔴, what it means, and the helper's reasons (session-screen §6.3,
 * cli-sandbox §3). Only CLI screens use it: a direct chat has no protection status, so nothing here is shown for one.
 */
export function ProtectionLine({ status, cliName, testId = 'protection-status' }: { status: ProtectionStatus; cliName: string; testId?: string }) {
  if (status.status === 'none') return null;
  return (
    <div className="ss-protect" data-testid={testId} data-level={status.status} role="status">
      <b>
        <span aria-hidden>{protectionMark(status.status)}</span> {protectionTitle(status.status, cliName)}
      </b>
      {status.reasons.length > 0 && (
        <ul data-testid={`${testId}-reasons`}>
          {status.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The two buttons of a refused start (session-screen §6.3): red offers only "보호 없이 이번만 시작". */
export function confirmLabel(kind: 'unprotected' | 'partial'): string {
  return kind === 'unprotected' ? t('보호 없이 이번만 시작', 'Start once without protection') : t('일부 보호로 시작', 'Start with partial protection');
}
