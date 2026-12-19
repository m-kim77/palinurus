import { useEffect, useRef } from 'react';
import { LEVEL_KINDS, kindName, type AllowKind, type NamedLevel } from '../../../lib/autoallow/rules';
import { t } from '../../../lib/i18n';

type LooseLevel = Extract<NamedLevel, 'high' | 'full'>;

/** What is asked whatever the level or the rules say; running JavaScript only while it is not set to always allowed. */
export function alwaysAsked(evalAllowed = false): string[] {
  const js = evalAllowed ? [] : [t('JavaScript 실행', 'running JavaScript')];
  return [t('비밀번호·카드 입력 양식', 'password and card forms'), ...js, t('데이터를 바꾸는 Recon 재전송', 'recon resends that change data')];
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
  const keep = useFocusOnMount();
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
        <button ref={keep} className="ghost small-btn" data-testid={`autonomy-${level}-keep`} onClick={onKeep}>
          {t('그대로 두기', 'Keep as is')}
        </button>
        <button className="danger small-btn" data-testid={`autonomy-${level}-confirm`} onClick={onConfirm}>
          {t('바꾸기', 'Change')}
        </button>
      </div>
    </div>
  );
}

/** Kinds that are hard to undo: moving one to "Runs right away" takes the same second press as a loose level. */
export const WEIGHTY_KINDS: readonly AllowKind[] = ['send', 'delete', 'pay', 'account'];

interface ChipWarningProps {
  kind: AllowKind;
  onKeep: () => void;
  onConfirm: () => void;
}

/** The second press before a hard-to-undo kind runs without asking. */
export function ChipWarning({ kind, onKeep, onConfirm }: ChipWarningProps) {
  const keep = useFocusOnMount();
  const name = kindName(kind);
  return (
    <div className="warn-box" role="alertdialog" aria-labelledby="chip-warn-title" data-testid="autonomy-chip-warning">
      <b id="chip-warn-title">{t(`${name}을(를) 바로 실행할까요?`, `Run ${name} right away?`)}</b>
      <p>{t(`AI가 ${name} 버튼을 묻지 않고 누릅니다. 되돌리기 어려운 일입니다. 그래도 묻는 것: ${alwaysAsked().join(', ')}.`, `The AI will press ${name} buttons without asking. That is hard to undo. Still asked: ${alwaysAsked().join(', ')}.`)}</p>
      <div className="row tight end">
        <button ref={keep} className="ghost small-btn" data-testid="autonomy-chip-keep" onClick={onKeep}>
          {t('그대로 두기', 'Keep as is')}
        </button>
        <button className="danger small-btn" data-testid="autonomy-chip-confirm" onClick={onConfirm}>
          {t('바로 실행으로 옮기기', 'Move to Runs right away')}
        </button>
      </div>
    </div>
  );
}

/** A ref that takes focus when the box appears, so a keyboard user lands on the safe answer. */
function useFocusOnMount(): React.RefObject<HTMLButtonElement | null> {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => ref.current?.focus(), []);
  return ref;
}
