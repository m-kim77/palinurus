import { t } from '../../../lib/i18n';
import type { TerminalCloseTabsPolicy } from '../../../lib/settings';

interface Props {
  sessionId: string;
  running: boolean;
  /** How many tabs the agent opened. */
  agentTabCount: number;
  /** The setting asks the user what to do with those tabs. */
  askAboutTabs: boolean;
  closeTabsPolicy: TerminalCloseTabsPolicy;
  cleaningUp: boolean;
  rememberChoice: boolean;
  onRememberChange: (remember: boolean) => void;
  onFinish: (sessionId: string, choice: Exclude<TerminalCloseTabsPolicy, 'ask'>, remember: boolean) => void;
  onCancel: () => void;
}

/** "End this session?" with the choice about the tabs the agent opened. */
export function TerminalStopPrompt({ sessionId, running, agentTabCount, askAboutTabs, closeTabsPolicy, cleaningUp, rememberChoice, onRememberChange, onFinish, onCancel }: Props) {
  return (
    <div className="terminal-stop-prompt" data-testid={askAboutTabs ? 'terminal-stop-cleanup-prompt' : 'terminal-stop-prompt'}
      role="alertdialog" aria-labelledby="terminal-stop-heading">
      <b className="small" id="terminal-stop-heading">{t('이 세션을 끝낼까요?', 'End this session?')}</b>
      {running && (
        <span className="small" data-testid="terminal-stop-running">{t('실행 중인 작업도 중지됩니다.', 'The running task stops too.')}</span>
      )}
      {askAboutTabs ? <>
        <span className="small">
          {t(
            `이 세션에서 에이전트가 연 탭 ${agentTabCount}개를 어떻게 할까요?`,
            `What should we do with the ${agentTabCount} agent-opened tabs from this session?`,
          )}
        </span>
        <label className="terminal-stop-remember small">
          <input
            type="checkbox"
            data-testid="terminal-stop-remember"
            checked={rememberChoice}
            onChange={(e) => onRememberChange(e.target.checked)}
          />
          <span>{t('이 선택 기억하기', 'Remember this choice')}</span>
        </label>
      </> : agentTabCount > 0 && (
        <span className="small">
          {closeTabsPolicy === 'cleanup'
            ? t('에이전트가 연 탭도 정리합니다.', 'The agent’s tabs will also be cleaned up.')
            : t('에이전트가 연 탭은 열어 둡니다.', 'The agent’s tabs will stay open.')}
        </span>
      )}
      <div className="row tight">
        {askAboutTabs ? <>
          <button
            className="danger small-btn"
            data-testid="terminal-stop-cleanup"
            disabled={cleaningUp}
            onClick={() => onFinish(sessionId, 'cleanup', rememberChoice)}
          >
            {t('끝내고 탭 정리', 'End and clean up tabs')}
          </button>
          <button
            className="ghost small-btn"
            data-testid="terminal-stop-keep"
            onClick={() => onFinish(sessionId, 'keep', rememberChoice)}
          >
            {t('끝내고 탭 유지', 'End and keep tabs')}
          </button>
        </> : (
          <button className="danger small-btn" data-testid="terminal-stop-confirm"
            onClick={() => onFinish(sessionId, closeTabsPolicy === 'cleanup' ? 'cleanup' : 'keep', false)}>
            {t('끝내기', 'End session')}
          </button>
        )}
        <button
          className="ghost small-btn"
          data-testid="terminal-stop-cancel"
          onClick={onCancel}
        >
          {t('취소', 'Cancel')}
        </button>
      </div>
    </div>
  );
}
