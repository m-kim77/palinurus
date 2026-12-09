import { useEffect, useState } from 'react';
import { canAllowBeyondOnce, siteKey, type ConfirmChoice } from '../../lib/agent/allow';
import type { ConfirmKind } from '../../lib/agent/tools';
import { t } from '../../lib/i18n';

/** How long the answers stay inert after the bar appears, so a click meant for what was there before does not approve. */
export const CONFIRM_GUARD_MS = 400;

/** False for the first moments after mount: the bar pops up under the pointer while the user is doing something else. */
export function useClickGuard(ms: number = CONFIRM_GUARD_MS): boolean {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return armed;
}

/** Enter must never approve: the user may be typing when the bar appears. Space and a click still work. */
export function blockEnter(e: React.KeyboardEvent<HTMLButtonElement>): void {
  if (e.key === 'Enter') e.preventDefault();
}

/**
 * The answers to a confirmation before a risky action. Deny and allow-once carry the
 * same weight; the wider grants (this session, always on this site) sit on a second
 * line. An upload or JavaScript evaluation is asked every time.
 */
interface ConfirmButtonsProps {
  kind: ConfirmKind;
  /** The page's host, for "always allow on this site". */
  host?: string;
  answer: (c: ConfirmChoice) => void;
  testPrefix: string;
}

export function ConfirmButtons({ kind, host, answer, testPrefix }: ConfirmButtonsProps) {
  const armed = useClickGuard();
  const beyondOnce = canAllowBeyondOnce(kind);
  const site = host ? siteKey(host) : '';
  return (
    <div className="confirm-actions">
      <div className="confirm-main">
        <button className="ghost" data-testid={`${testPrefix}-deny`} disabled={!armed} onClick={() => answer('deny')}>
          {t('거절', 'Deny')}
        </button>
        <button className="ghost allow" data-testid={`${testPrefix}-allow`} disabled={!armed} onKeyDown={blockEnter} onClick={() => answer('once')}>
          {t('이번만 허용', 'Allow once')}
        </button>
      </div>
      {beyondOnce && (
        <div className="confirm-more">
          <button
            className="link"
            data-testid={`${testPrefix}-allow-session`}
            disabled={!armed}
            onKeyDown={blockEnter}
            title={t('이 대화(MCP는 이 클라이언트)에서만, 새 대화를 시작하거나 사이드 패널을 닫을 때까지 이런 버튼은 묻지 않습니다', 'Only in this chat (for MCP: this client), buttons like this are not asked about until a new chat starts or the side panel closes')}
            onClick={() => answer('session')}
          >
            {t('이번 세션 동안 허용', 'Allow this session')}
          </button>
          {site && (
            <button
              className="link"
              data-testid={`${testPrefix}-allow-site`}
              disabled={!armed}
              onKeyDown={blockEnter}
              title={t('설정 → 안전과 통제에서 지울 수 있습니다', 'You can remove it in Settings → Safety')}
              onClick={() => answer('site')}
            >
              {t(`${site}에서 항상 허용`, `Always allow on ${site}`)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
