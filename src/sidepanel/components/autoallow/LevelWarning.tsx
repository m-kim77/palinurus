import { LEVEL_KINDS, kindName, type NamedLevel } from '../../../lib/autoallow/rules';
import { t } from '../../../lib/i18n';

type LooseLevel = Extract<NamedLevel, 'high' | 'full'>;

/** What is asked whatever the level or the rules say. */
export function alwaysAsked(): string[] {
  return [t('비밀번호·카드 입력 양식', 'password and card forms'), t('JavaScript 실행', 'running JavaScript'), t('데이터를 바꾸는 Recon 재전송', 'recon resends that change data')];
}

/** Everything a loose level still asks about, in the user's language. */
function stillAsked(level: LooseLevel): string[] {
  if (level === 'full') return [...alwaysAsked(), t('파일 올리기', 'file uploads')];
  return [kindName('pay'), kindName('account'), ...alwaysAsked()];
}

interface LevelWarningProps {
  level: LooseLevel;
  onKeep: () => void;
  onConfirm: () => void;
}

/** The second, deliberate press before a loose level: what will no longer be asked, and what still is. */
export function LevelWarning({ level, onKeep, onConfirm }: LevelWarningProps) {
  const full = level === 'full';
  const unasked = LEVEL_KINDS[level].map(kindName).join(', ');
  const asked = stillAsked(level).join(', ');
  return (
    <div className="warn-box" role="alertdialog" aria-labelledby={`lvl-warn-${level}`} data-testid={`autonomy-${level}-warning`}>
      <b id={`lvl-warn-${level}`}>{full ? t('묻지 않기로 바꿀까요?', "Switch to Don't ask?") : t('결제·계정만 묻도록 바꿀까요?', 'Ask only for payments and accounts?')}</b>
      <p data-testid={`autonomy-${level}-unasked`}>{t(`더 이상 묻지 않고 바로 실행합니다: ${unasked}.`, `No longer asked, run right away: ${unasked}.`)}</p>
      <p>
        {full
          ? t('결제, 구독, 계정 탈퇴까지 AI가 묻지 않고 누릅니다. 되돌리기 어려운 일입니다.', 'The AI will pay, subscribe and close accounts without asking. That is hard to undo.')
          : t('AI가 메시지 보내기와 삭제를 묻지 않고 누릅니다. 되돌리기 어려운 일입니다.', 'The AI will send messages and delete things without asking. That is hard to undo.')}
      </p>
      <p data-testid={`autonomy-${level}-still-asked`}>{t(`그래도 묻는 것: ${asked}.`, `Still asked: ${asked}.`)}</p>
      <div className="row tight end">
        <button className="ghost small-btn" data-testid={`autonomy-${level}-keep`} onClick={onKeep}>
          {t('그대로 두기', 'Keep as is')}
        </button>
        <button className="danger small-btn" data-testid={`autonomy-${level}-confirm`} onClick={onConfirm}>
          {t('바꾸기', 'Change')}
        </button>
      </div>
    </div>
  );
}
