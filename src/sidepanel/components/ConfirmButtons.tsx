import { canAllowBeyondOnce, siteKey, type ConfirmChoice } from '../../lib/agent/allow';
import type { ConfirmKind } from '../../lib/agent/tools';
import { t } from '../../lib/i18n';

/**
 * The answers to a confirmation before a risky action. A click may also be
 * allowed for the rest of the session or always on its site; an upload or
 * JavaScript evaluation is asked every time.
 */
interface ConfirmButtonsProps {
  kind: ConfirmKind;
  /** The page's host, for "always allow on this site". */
  host?: string;
  answer: (c: ConfirmChoice) => void;
  testPrefix: string;
}

export function ConfirmButtons({ kind, host, answer, testPrefix }: ConfirmButtonsProps) {
  const beyondOnce = canAllowBeyondOnce(kind);
  const site = host ? siteKey(host) : '';
  return (
    <span className="confirm-actions">
      <button data-testid={`${testPrefix}-allow`} onClick={() => answer('once')}>
        {t('허용', 'Allow')}
      </button>
      {beyondOnce && (
        <button
          data-testid={`${testPrefix}-allow-session`}
          title={t('이 대화(MCP는 이 클라이언트)에서만, 새 대화를 시작하거나 사이드 패널을 닫을 때까지 이런 버튼은 묻지 않습니다', 'Only in this chat (for MCP: this client), buttons like this are not asked about until a new chat starts or the side panel closes')}
          onClick={() => answer('session')}
        >
          {t('이번 세션 허용', 'Allow this session')}
        </button>
      )}
      {beyondOnce && site && (
        <button data-testid={`${testPrefix}-allow-site`} title={t('설정 → 에이전트에서 지울 수 있습니다', 'You can remove it in Settings → Agent')} onClick={() => answer('site')}>
          {t(`${site}에서 항상 허용`, `Always allow on ${site}`)}
        </button>
      )}
      <button className="ghost" data-testid={`${testPrefix}-deny`} onClick={() => answer('deny')}>
        {t('거부', 'Deny')}
      </button>
    </span>
  );
}
