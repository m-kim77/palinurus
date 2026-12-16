import { useState } from 'react';
import type { FillPrompt, PersonalAnswer, PersonalRequest } from '../../lib/agent/personal-tools';
import { t } from '../../lib/i18n';
import { MaskedPersonalInput } from './MaskedPersonalInput';

interface AnswerPending extends PersonalRequest {
  id: string;
  client: string;
  answer: (result: PersonalAnswer | null) => void;
}

interface FillPending {
  id: string;
  client: string;
  rows: FillPrompt[];
  answer: (result: boolean[] | null) => void;
}

export type PersonalPending = AnswerPending | FillPending;

export function PersonalCard({ pending }: { pending: PersonalPending }) {
  return 'rows' in pending ? <FillCard pending={pending} /> : <AnswerCard pending={pending} />;
}

function FillCard({ pending }: { pending: FillPending }) {
  const [remember, setRemember] = useState(() => pending.rows.map(() => false));
  return (
    <div className="confirm-bar personal-card" data-testid="personal-fill" role="alertdialog">
      <b>{t(`${pending.client}의 개인 정보 입력을 허용할까요?`, `Allow ${pending.client} to fill personal information?`)}</b>
      <small>{t('입력 즉시 사이트에서 값을 읽을 수 있습니다.', 'The site can read each value immediately, before submission.')}</small>
      {pending.rows.map(({ label, group, site }, i) => (
        <div key={i} className="identity-confirm-body">
          <bdi>{[group, label].filter(Boolean).join(' · ')}</bdi>
          <strong dir="ltr">{site}</strong>
          <label><input type="checkbox" checked={remember[i]} onChange={e => setRemember(remember.map((v, j) => j === i ? e.target.checked : v))} />
            {t('이 사이트에서 이 항목 항상 허용', 'Always allow this field on this site')}</label>
        </div>
      ))}
      <div className="row tight">
        <button className="ghost" data-testid="personal-deny" onClick={() => pending.answer(null)}>{t('거절', 'Decline')}</button>
        <button data-testid="personal-allow" onClick={() => pending.answer(remember)}>{t('입력 허용', 'Allow fill')}</button>
      </div>
    </div>
  );
}

function AnswerCard({ pending }: { pending: AnswerPending }) {
  const [save, setSave] = useState(pending.defaultSave);
  const [answers, setAnswers] = useState(() =>
    pending.initialAnswers ?? pending.items.map(() => ({ value: '', aiVisible: false })),
  );
  return (
    <div className="confirm-bar personal-card" data-testid="personal-card" role="alertdialog">
      <b>{t(`${pending.client}에서 다음 정보가 필요합니다`, `${pending.client} requests these details`)}</b>
      <small>{t(
        '라벨과 그룹은 평문으로 저장되며 AI가 볼 수 있습니다. 비밀번호, 카드·계좌·주민번호, 인증 코드는 입력하지 마세요. 입력한 값은 스크린샷에 보일 수 있습니다.',
        'Labels and groups are visible to AI and stored in plain text. Never enter passwords, card, bank or national ID numbers, or verification codes. Screenshots may show filled values.',
      )}</small>
      <small data-testid="personal-site">{pending.site
        ? t(`계속하면 이 항목들을 ${pending.site} 에서 항상 허용합니다. 이 사이트에서는 입력 전에 다시 묻지 않습니다. 다른 사이트에서는 계속 확인합니다.`,
          `Continuing always allows these fields on ${pending.site}: they will be filled there without asking again. Any other site still asks.`)
        : t('사이트를 확인할 수 없어 어떤 사이트도 미리 허용하지 않습니다. 입력할 때 각 사이트마다 확인합니다.',
          'No site could be identified, so no site is allowed in advance. Each site asks when filling.')}</small>
      {pending.items.map(({ label, group, why, type }, i) => (
        <div key={i} className="identity-confirm-body">
          <label htmlFor={`personal-answer-${i}`}><b>{[group, label].filter(Boolean).join(' · ')}</b> ({type})</label>
          <span>{why}</span>
          <MaskedPersonalInput id={`personal-answer-${i}`} data-testid={`personal-answer-${i}`}
            value={answers[i].value} onChange={e => setAnswers(answers.map((a, j) => j === i ? { ...a, value: e.target.value } : a))} />
          <label><input type="checkbox" checked={answers[i].aiVisible}
            onChange={e => setAnswers(answers.map((a, j) => j === i ? { ...a, aiVisible: e.target.checked } : a))} />
            {t('AI에 이 값 공개', 'Share this value with AI')}</label>
        </div>
      ))}
      <select aria-label={t('저장 방법', 'Storage')} data-testid="personal-storage" value={save ? 'vault' : 'session'} onChange={e => setSave(e.target.value === 'vault')}>
        <option value="session">{t('이번 세션만 사용', 'This session only')}</option>
        <option value="vault">{t('보관함에 저장', 'Save in vault')}</option>
      </select>
      {save && pending.status !== 'unlocked' && (
        <small>{t('보관함에 저장하려면 비밀번호가 필요합니다.', 'A password is required to save in the vault.')}</small>
      )}
      <div className="row tight">
        <button className="ghost" onClick={() => pending.answer(null)}>{t('취소', 'Cancel')}</button>
        <button data-testid="personal-continue" disabled={answers.some(a => !a.value.trim())}
          onClick={() => pending.answer({ save, answers })}>{t('계속', 'Continue')}</button>
      </div>
    </div>
  );
}
