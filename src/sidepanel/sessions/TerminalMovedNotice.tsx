// G1: told once, to whoever has the terminal on, that the Terminal top tab moved into the chat's session row.
import { useEffect, useState } from 'react';
import { t } from '../../lib/i18n';
import './sessions.css';
import './cli-project-row.css';

/** The storage key that remembers the notice was dismissed. */
export const TERMINAL_MOVED_KEY = 'terminalMovedSeen';

export function TerminalMovedNotice({ show }: { show: boolean }) {
  // Unknown until storage answers: nothing flashes for those who dismissed it already.
  const [seen, setSeen] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!show) return;
    let live = true;
    chrome.storage.local.get(TERMINAL_MOVED_KEY).then(
      (r) => live && setSeen(r[TERMINAL_MOVED_KEY] === true),
      // Unreadable storage: the notice is shown; dismissing it still hides it for this panel.
      () => live && setSeen(false),
    );
    return () => {
      live = false;
    };
  }, [show]);
  if (!show || seen !== false) return null;
  const dismiss = () => {
    setSeen(true);
    chrome.storage.local.set({ [TERMINAL_MOVED_KEY]: true }).catch((e: unknown) => console.warn('[palinurus] the terminal notice could not be kept:', e instanceof Error ? e.name : typeof e));
  };
  const full = t(
    'CLI 세션은 이제 채팅의 세션 탭에 있습니다. ＋에서 CLI를 시작하세요. 예전 화면은 설정 → 채팅과 작업에서 되돌릴 수 있습니다.',
    'CLI sessions are now tabs of the chat’s session row. Start one with ＋. The old screen can be turned back in Settings → Chat.',
  );
  // One line: the gist, with the whole notice as its hover text and accessible description.
  return (
    <div className="ss-moved ss-moved-line" role="status" data-testid="terminal-moved-notice" title={full}>
      <span aria-hidden>ℹ︎</span>
      <span className="ss-grow ell">{t('터미널은 이제 채팅 탭 안 · ＋에서 CLI 시작', 'The terminal is now in the chat tab · start a CLI with ＋')}</span>
      <span className="sr-only">{full}</span>
      <button type="button" className="ghost small-btn" data-testid="terminal-moved-ok" onClick={dismiss}>
        {t('확인', 'OK')}
      </button>
    </div>
  );
}
