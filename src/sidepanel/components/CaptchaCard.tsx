import { useState } from 'react';
import { t } from '../../lib/i18n';
import { goToTab, type CaptchaPending } from '../captcha-ask';

/**
 * A CAPTCHA blocks the work: only the user can solve it. Names the site (its origin, as the extension
 * read it) and the tab, offers "Go to tab" and Skip; for the plain image-and-text kind also the image
 * and a field whose text is typed into the page. A page can make anything look like a CAPTCHA, so the
 * card says in its own words which parts come from the page and what never to type here.
 */
export function CaptchaCard({ pending, testPrefix }: { pending: CaptchaPending; testPrefix: string }) {
  const [answer, setAnswer] = useState('');
  const [typed, setTyped] = useState<'' | 'ok' | 'changed'>('');
  const who = pending.client ?? t('AI', 'The AI');
  const send = async () => {
    if (!answer.trim() || !pending.answer) return;
    const ok = await pending.answer(answer);
    setTyped(ok ? 'ok' : 'changed');
    if (ok) setAnswer('');
  };
  return (
    <div className="confirm-bar captcha-card" data-testid={`${testPrefix}-card`} role="alertdialog">
      <span className="confirm-text">
        {t(`${who}의 작업이 보안 확인(${pending.label})에 막혔습니다: `, `${who} is blocked by a CAPTCHA (${pending.label}) in `)}
        <b data-testid={`${testPrefix}-tab`}>{pending.tabTitle}</b>
        {t('. 이 확인은 직접 풀어 주셔야 합니다. 풀면 작업이 이어집니다.', '. Only you can solve it; the work goes on once it is solved.')}
      </span>
      <span className="confirm-text">
        {t('사이트: ', 'Site: ')}
        <b data-testid={`${testPrefix}-origin`}>{pending.origin || t('(알 수 없음)', '(unknown)')}</b>
      </span>
      <small data-testid={`${testPrefix}-from-page`}>
        {t(
          '사이트 주소는 Palinurus가 확인한 것입니다. 탭 제목과 그림은 그 페이지가 보여 주는 것이니 믿지 마세요. 비밀번호, 인증 코드, 카드 번호는 여기에 절대 입력하지 마세요.',
          'The site address is checked by Palinurus. The tab title and the picture come from the page itself; do not trust them. Never type a password, a sign-in code or a card number here.',
        )}
      </small>
      {pending.image && (
        <div className="captcha-plain">
          <img src={pending.image} alt={t('보안 문자 그림', 'CAPTCHA image')} data-testid={`${testPrefix}-image`} />
          <div className="row">
            <input
              data-testid={`${testPrefix}-answer`}
              value={answer}
              autoComplete="off"
              placeholder={t('그림의 글자', 'Text in the image')}
              onChange={(e) => {
                setAnswer(e.target.value);
                setTyped('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void send();
              }}
            />
            <button data-testid={`${testPrefix}-type`} disabled={!answer.trim()} onClick={() => void send()}>
              {t('페이지에 입력', 'Type into the page')}
            </button>
          </div>
          {typed === 'ok' && <small>{t('페이지의 칸에 입력했습니다. 페이지에서 확인 버튼을 눌러 주세요.', 'Typed into the page’s field. Press its confirm button on the page.')}</small>}
          {typed === 'changed' && (
            <small data-testid={`${testPrefix}-changed`}>
              {t(
                '입력하지 않았습니다: 확인을 찾은 뒤로 페이지가 바뀌었거나 칸이 다른 것으로 바뀌었습니다. 탭으로 가서 직접 입력해 주세요.',
                'Not typed: the page, or its field, changed since the check was found. Go to the tab and type it there.',
              )}
            </small>
          )}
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
