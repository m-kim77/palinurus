import { useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import {
  readUserMaskRules, replacementOf, saveUserMaskRules, USER_MASK_KEY, USER_MASK_KINDS, validateUserMaskRule,
  MAX_USER_MASK_LABEL, type UserMaskKind, type UserMaskRule,
} from '../../../lib/mask/user-rules';

const KIND_LABELS: Record<UserMaskKind, () => string> = {
  password: () => t('비밀번호', 'Password'),
  phone: () => t('전화번호', 'Phone number'),
  email: () => t('이메일', 'Email'),
  address: () => t('주소', 'Address'),
  text: () => t('기타', 'Other'),
};

/** First character, then dots: enough to recognise a row without showing the value. */
const shownValue = (value: string) => `${Array.from(value)[0] ?? ''}•••`;

export function UserMaskSection() {
  const [rules, setRules] = useState<UserMaskRule[]>([]);
  const [kind, setKind] = useState<UserMaskKind>('password');
  const [value, setValue] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const refresh = () => void readUserMaskRules().then(setRules).catch(() => setError(t('목록을 읽지 못했습니다.', 'Could not read the list.')));
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && USER_MASK_KEY in changes) refresh();
    };
    refresh();
    chrome.storage.onChanged?.addListener(changed);
    return () => chrome.storage.onChanged?.removeListener(changed);
  }, []);

  async function write(next: UserMaskRule[]) {
    try {
      await saveUserMaskRules(next);
      setRules(next);
      setError('');
    } catch {
      setError(t('저장하지 못했습니다. 다시 시도하세요.', 'Could not save. Try again.'));
    }
  }

  async function add() {
    const checked = validateUserMaskRule({ kind, value, label }, rules);
    if (!checked.ok) return setError(checked.error);
    await write([...rules, { id: crypto.randomUUID(), ...checked.rule }]);
    setValue('');
    setLabel('');
  }

  return (
    <div data-testid="user-mask-section">
      <h4>{t('AI에게 가릴 내 정보', 'Hide from the AI')}</h4>
      <p className="hint small">{t(
        '이 기기에만 저장되며 설정 백업에는 들어가지 않습니다. AI에게 보내는 글에서는 값 대신 바꿀 말이 보입니다. 사진(스크린샷)은 페이지 글에서 찾을 수 있는 곳만 가려집니다.',
        'Stored only on this device and not in settings backups. Text sent to the AI shows the replacement instead of the value. Pictures (screenshots) hide it where the page text can be found.',
      )}</p>
      {rules.map(rule => (
        <div key={rule.id} className="card-head" data-testid="user-mask-entry">
          <small>{KIND_LABELS[rule.kind]()}</small>
          <b className="ell grow" dir="ltr">{shownValue(rule.value)} → {replacementOf(rule)}</b>
          <button className="ghost small-btn" onClick={() => void write(rules.filter(r => r.id !== rule.id))}>{t('삭제', 'Delete')}</button>
        </div>
      ))}
      <div className="card">
        <div className="row tight">
          <select aria-label={t('종류', 'Type')} data-testid="user-mask-kind" value={kind} onChange={e => setKind(e.target.value as UserMaskKind)}>
            {USER_MASK_KINDS.map(k => <option key={k} value={k}>{KIND_LABELS[k]()}</option>)}
          </select>
          <input data-testid="user-mask-value" type={kind === 'password' ? 'password' : 'text'} autoComplete="off"
            aria-label={t('가릴 값', 'Value to hide')} placeholder={t('가릴 값', 'Value to hide')}
            value={value} onChange={e => setValue(e.target.value)} />
        </div>
        <div className="row tight">
          <input data-testid="user-mask-label" maxLength={MAX_USER_MASK_LABEL + 10} aria-label={t('바꿀 말', 'Replacement word')}
            placeholder={t('비워 두면 ***', 'Empty = ***')} value={label} onChange={e => setLabel(e.target.value)} />
          <button data-testid="user-mask-add" disabled={!value.trim()} onClick={() => void add()}>{t('추가', 'Add')}</button>
        </div>
        {error && <p role="alert" className="hint small">{error}</p>}
      </div>
    </div>
  );
}
