import { useEffect, useState } from 'react';
import { t } from '../../../lib/i18n';
import { newPersonalField, PERSONAL_TYPES, type PersonalField } from '../../../lib/vault/personal';
import { loadPersonalFields, updatePersonalFields, VAULT_STORAGE_KEY } from '../../../lib/vault/store';

const blank = () => newPersonalField({ label: '', type: 'text', group: '', value: '' });

export function PersonalSection() {
  const [fields, setFields] = useState<PersonalField[]>([]);
  const [draft, setDraft] = useState<PersonalField | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const refresh = () => void loadPersonalFields().then(list => setFields(list ?? [])).catch(() => setError(true));
    const changed = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (VAULT_STORAGE_KEY in changes) refresh();
    };
    refresh();
    chrome.storage.onChanged?.addListener(changed);
    return () => chrome.storage.onChanged?.removeListener(changed);
  }, []);

  async function write(id: string, replacement?: PersonalField) {
    try {
      const next = await updatePersonalFields(current => [
        ...current.filter(f => f.id !== id),
        ...(replacement ? [newPersonalField(replacement)] : []),
      ]);
      setFields(next);
      setDraft(null);
      setError(false);
    } catch {
      setError(true);
    }
  }

  return (
    <div data-testid="personal-section">
      <h4>{t('개인 정보 카드', 'Personal information')}</h4>
      <p className="hint small">{t(
        '값은 암호화됩니다. 라벨과 그룹은 평문으로 저장되며 AI가 볼 수 있으니 민감한 내용을 쓰지 마세요. 사이트에 입력한 값은 스크린샷에 보일 수 있습니다.',
        'Values are encrypted. Labels and groups are stored in plain text and visible to AI. Keep sensitive information out of them. Screenshots may show filled values.',
      )}</p>
      {fields.map(field => (
        <div key={field.id} className="card-head" data-testid="personal-entry">
          <b className="ell grow">{[field.group, field.label].filter(Boolean).join(' · ')}</b>
          <small>{field.type}{field.aiVisible ? ' · AI' : ''}</small>
          <button className="ghost small-btn" onClick={() => setDraft(field)}>{t('수정', 'Edit')}</button>
          <button className="ghost small-btn" onClick={() => void write(field.id)}>{t('삭제', 'Delete')}</button>
        </div>
      ))}
      {draft ? (
        <div className="card">
          <div className="row tight">
            <input data-testid="personal-label" placeholder={t('라벨', 'Label')} value={draft.label} onChange={e => setDraft({ ...draft, label: e.target.value })} />
            <select aria-label={t('종류', 'Type')} value={draft.type} onChange={e => setDraft({ ...draft, type: e.target.value as PersonalField['type'] })}>
              {PERSONAL_TYPES.map(type => <option key={type}>{type}</option>)}
            </select>
          </div>
          <div className="row tight">
            <input list="personal-groups" placeholder={t('그룹', 'Group')} value={draft.group} onChange={e => setDraft({ ...draft, group: e.target.value })} />
            <datalist id="personal-groups">
              {[...new Set([t('개인', 'Personal'), t('회사', 'Work'), t('가족', 'Family'), ...fields.map(f => f.group)])].map(g => <option key={g} value={g} />)}
            </datalist>
            <input type="password" autoComplete="off" data-testid="personal-value" placeholder={t('값', 'Value')} value={draft.value} onChange={e => setDraft({ ...draft, value: e.target.value })} />
          </div>
          {!!draft.allowedOrigins?.length && <p className="hint small">
            {t('항상 허용된 사이트 (저장하면 초기화됩니다)', 'Always allowed sites (saving clears permissions)')} {draft.allowedOrigins.join(', ')}
          </p>}
          <label><input type="checkbox" checked={draft.aiVisible} onChange={e => setDraft({ ...draft, aiVisible: e.target.checked })} /> {t('AI에 값 공개', 'Share value with AI')}</label>
          <div className="row">
            <button data-testid="personal-save" disabled={!draft.label.trim() || !draft.value.trim()} onClick={() => void write(draft.id, draft)}>{t('저장', 'Save')}</button>
            <button className="ghost" onClick={() => setDraft(null)}>{t('취소', 'Cancel')}</button>
          </div>
        </div>
      ) : <button className="ghost small-btn" data-testid="personal-add" onClick={() => setDraft(blank())}>{t('항목 추가', 'Add field')}</button>}
      {error && <p role="alert">{t('보관함을 다시 열고 시도하세요.', 'Reopen the vault and try again.')}</p>}
    </div>
  );
}
