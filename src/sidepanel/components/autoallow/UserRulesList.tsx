import { useState } from 'react';
import type { SaveRuleResult } from '../../../lib/autoallow/rule-store';
import { RULE_EFFECTS, type RuleEffect, type UserRule } from '../../../lib/autoallow/user-rules';
import { t } from '../../../lib/i18n';

export function effectName(effect: RuleEffect): string {
  if (effect === 'allow') return t('바로 실행', 'Run right away');
  if (effect === 'ask') return t('확인 후 실행', 'Ask first');
  return t('항상 거절', 'Always refuse');
}

type Draft = Omit<UserRule, 'id'> & { id?: string };
const EMPTY: Draft = { site: '', text: '', effect: 'allow' };

interface RuleFormProps {
  initial: Draft;
  onSave: (draft: Draft) => Promise<SaveRuleResult>;
  onCancel: () => void;
}

function RuleForm({ initial, onSave, onCancel }: RuleFormProps) {
  const [draft, setDraft] = useState<Draft>(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const saved = await onSave(draft);
      if (saved.ok) return onCancel();
      setError(saved.error);
    } catch (e) {
      setError(t(`저장하지 못했습니다: ${(e as Error).message}`, `Could not save it: ${(e as Error).message}`));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="rule-form" data-testid="rule-form">
      <label className="small">
        {t('사이트', 'Site')}
        <input data-testid="rule-site" value={draft.site} placeholder="https://example.com · *.example.com" onChange={(e) => setDraft({ ...draft, site: e.target.value })} />
      </label>
      <label className="small">
        {t('버튼 이름에 들어 있는 글자', "Text in the button's name")}
        <input data-testid="rule-text" value={draft.text} placeholder={t('예: 구독', 'e.g. Subscribe')} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
      </label>
      <label className="small">
        {t('할 일', 'Effect')}
        <select data-testid="rule-effect" value={draft.effect} onChange={(e) => setDraft({ ...draft, effect: e.target.value as RuleEffect })}>
          {RULE_EFFECTS.map((effect) => (
            <option key={effect} value={effect}>
              {effectName(effect)}
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p className="hint small warn" role="alert" data-testid="rule-error">
          {error}
        </p>
      )}
      <div className="row tight end">
        <button type="button" className="ghost small-btn" data-testid="rule-cancel" onClick={onCancel}>
          {t('취소', 'Cancel')}
        </button>
        <button type="button" className="small-btn" data-testid="rule-save" disabled={busy} onClick={() => void submit()}>
          {t('저장', 'Save')}
        </button>
      </div>
    </div>
  );
}

interface UserRulesListProps {
  rules: readonly UserRule[];
  onSave: (draft: Draft) => Promise<SaveRuleResult>;
  onRemove: (id: string) => Promise<void>;
}

/** The user's own button rules: listed, added, edited and deleted here, and nowhere else. */
export function UserRulesList({ rules, onSave, onRemove }: UserRulesListProps) {
  /** The rule being edited ('' for a new one), or null when no form is open. */
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const remove = async (id: string) => {
    setError('');
    try {
      await onRemove(id);
    } catch (e) {
      setError(t(`지우지 못했습니다: ${(e as Error).message}`, `Could not delete it: ${(e as Error).message}`));
    }
  };
  return (
    <div className="allowed-sites" data-testid="rules-list">
      <div className="card-head">
        <small className="muted">{t('버튼별 규칙', 'Button rules')}</small>
        <span className="spacer" />
        {editing === null && (
          <button type="button" className="ghost small-btn" data-testid="rule-add" onClick={() => setEditing('')}>
            {t('규칙 추가', 'Add rule')}
          </button>
        )}
      </div>
      <p className="hint small">
        {t(
          '확인이 필요한 버튼에 단계보다 먼저 적용됩니다. "항상 거절"이 가장 앞서고, 비밀번호·카드 양식과 데이터를 바꾸는 재전송은 규칙으로도 바로 실행되지 않습니다.',
          'Applied to buttons that need a confirmation, before the level. "Always refuse" comes first; password and card forms and resends that change data never run right away by a rule.',
        )}
      </p>
      {editing === '' && <RuleForm initial={EMPTY} onSave={onSave} onCancel={() => setEditing(null)} />}
      {rules.map((rule) =>
        editing === rule.id ? (
          <RuleForm key={rule.id} initial={rule} onSave={onSave} onCancel={() => setEditing(null)} />
        ) : (
          <div key={rule.id} className="card-head allowed-site" data-testid="rule-row">
            <span className="allowed-site-host">
              {rule.site} · “{rule.text}” · <b>{effectName(rule.effect)}</b>
            </span>
            <span className="spacer" />
            <button type="button" className="ghost small-btn" data-testid="rule-edit" onClick={() => setEditing(rule.id)}>
              {t('수정', 'Edit')}
            </button>
            <button type="button" className="ghost small-btn" data-testid="rule-delete" onClick={() => void remove(rule.id)}>
              {t('삭제', 'Delete')}
            </button>
          </div>
        ),
      )}
      {error && (
        <p className="hint small warn" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
