import { useState } from 'react';
import { t } from '../../lib/i18n';
import { goToTab, type CaptchaPending } from '../captcha-ask';

/**
 * A CAPTCHA blocks the work: only the user can solve it. Names the tab, offers "Go to tab" and Skip;
 * for the plain image-and-text kind also the image and a field whose text is typed into the page.
 */
export function CaptchaCard({ pending, testPrefix }: { pending: CaptchaPending; testPrefix: string }) {
  const [answer, setAnswer] = useState('');
  const [typed, setTyped] = useState<'' | 'ok' | 'gone'>('');
  const who = pending.client ?? t('AI', 'The AI');
  const send = async () => {
    if (!answer.trim() || !pending.answer) return;
    const ok = await pending.answer(answer);
    setTyped(ok ? 'ok' : 'gone');
    if (ok) setAnswer('');
  };
  return (
    <div className="confirm-bar captcha-card" data-testid={`${testPrefix}-card`} role="alertdialog">
      <span className="confirm-text">
        {t(`${who}의 작업이 보안 확인(${pending.label})에 막혔습니다: `, `${who} is blocked by a CAPTCHA (${pending.label}) in `)}
        <b data-testid={`${testPrefix}-tab`}>{pending.tabTitle}</b>
        {t('. 이 확인은 직접 풀어 주셔야 합니다. 풀면 작업이 이어집니다.', '. Only you can solve it; the work goes on once it is solved.')}
      </span>
      {pending.image && (
        <div className="captcha-plain">
          <img src={pending.image} alt={t('보안 문자 그림', 'CAPTCHA image')} data-testid={`${testPrefix}-image`} />
          <div className="row">
            <input
              data-testid={`${testPrefix}-answer`}
              value={answer}
              autoComplete="off"
              placeholder={t('그림의 글자', 'Text in the image')}
              onChange={(e) => setAnswer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void send();
              }}
            />
            <button data-testid={`${testPrefix}-type`} disabled={!answer.trim()} onClick={() => void send()}>
              {t('페이지에 입력', 'Type into the page')}
            </button>
          </div>
          {typed === 'ok' && <small>{t('페이지의 칸에 입력했습니다. 페이지에서 확인 버튼을 눌러 주세요.', 'Typed into the page’s field. Press its confirm button on the page.')}</small>}
          {typed === 'gone' && <small>{t('페이지에서 칸을 찾지 못했습니다. 탭으로 가서 직접 입력해 주세요.', 'The field is gone from the page. Go to the tab and type it there.')}</small>}
        </div>
      )}
      <div className="confirm-main">
        <button data-testid={`${testPrefix}-go`} onClick={() => void goToTab(pending.tabId)}>
          {t('탭으로 이동', 'Go to tab')}
        </button>
        <button className="ghost" data-testid={`${testPrefix}-skip`} onClick={pending.skip}>
          {t('건너뛰기', 'Skip')}
        </button>
      </div>
    </div>
  );
}
