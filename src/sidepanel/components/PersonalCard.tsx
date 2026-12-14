import { useState } from 'react';
import type { PersonalAnswer, PersonalRequest } from '../../lib/agent/personal-tools';
import { t } from '../../lib/i18n';

export interface PersonalPending extends PersonalRequest {
  id: string;
  client: string;
  answer: (result: PersonalAnswer | null) => void;
}

export function PersonalCard({ pending }: { pending: PersonalPending }) {
  const [save, setSave] = useState(pending.defaultSave);
  const [answers, setAnswers] = useState(() => pending.items.map(() => ({ value: '', aiVisible: false })));
  return (
    <div className="confirm-bar personal-card" data-testid="personal-card" role="alertdialog">
      <b>{t(`${pending.client}에서 다음 정보가 필요합니다`, `${pending.client} requests these details`)}</b>
      <small>{t(
        '라벨과 그룹은 평문으로 저장되며 AI가 볼 수 있습니다. 비밀번호, 카드·계좌·주민번호, 인증 코드는 입력하지 마세요. 입력한 값은 스크린샷에 보일 수 있습니다.',
        'Labels and groups are visible to AI and stored in plain text. Never enter passwords, card, bank or national ID numbers, or verification codes. Screenshots may show filled values.',
      )}</small>
      {pending.items.map(({ label, group, why, type }, i) => (
        <div key={i} className="identity-confirm-body">
          <label htmlFor={`personal-answer-${i}`}><b>{[group, label].filter(Boolean).join(' · ')}</b> ({type})</label>
          <span>{why}</span>
          <input type="password" autoComplete="off" id={`personal-answer-${i}`} data-testid={`personal-answer-${i}`}
            value={answers[i].value} onChange={e => setAnswers(answers.map((a, j) => j === i ? { ...a, value: e.target.value } : a))} />
          <label><input type="checkbox" checked={answers[i].aiVisible}
            onChange={e => setAnswers(answers.map((a, j) => j === i ? { ...a, aiVisible: e.target.checked } : a))} />
            {t('AI에 이 값 공개', 'Share this value with AI')}</label>
        </div>
      ))}
      <select aria-label={t('저장 방법', 'Storage')} data-testid="personal-storage" value={save ? 'vault' : 'session'} onChange={e => setSave(e.target.value === 'vault')}>
        <option value="session">{t('이번 세션만 사용', 'This session only')}</option>
        <option value="vault">{t('앞으로도 저장', 'Save in vault')}</option>
      </select>
      <div className="row tight">
        <button className="ghost" onClick={() => pending.answer(null)}>{t('취소', 'Cancel')}</button>
        <button data-testid="personal-continue" disabled={answers.some(a => !a.value.trim())}
          onClick={() => pending.answer({ save, answers })}>{t('계속', 'Continue')}</button>
      </div>
    </div>
  );
}
