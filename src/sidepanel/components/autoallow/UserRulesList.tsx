import { useState } from 'react';
import type { SaveRuleResult } from '../../../lib/autoallow/rule-store';
import { MAX_RULE_TEXT, RULE_EFFECTS, effectName, shownText, type RuleEffect, type UserRule } from '../../../lib/autoallow/user-rules';
import { t } from '../../../lib/i18n';
import { Info } from '../settings/Info';

type Draft = Omit<UserRule, 'id'> & { id?: string };
const EMPTY: Draft = { site: '', text: '', effect: 'allow' };

/** The site of the tab the user is looking at, as an http(s) origin; '' when it is not a web page. */
export type CurrentSite = () => Promise<string>;

interface RuleFormProps {
  initial: Draft;
  onSave: (draft: Draft) => Promise<SaveRuleResult>;
  onCancel: () => void;
  currentSite?: CurrentSite;
}

function RuleForm({ initial, onSave, onCancel, currentSite }: RuleFormProps) {
  const [draft, setDraft] = useState<Draft>(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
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
  const fillCurrent = async (read: CurrentSite) => {
    setError('');
    try {
      const site = await read();
      if (site) return setDraft((d) => ({ ...d, site }));
      setError(t('지금 보고 있는 탭은 웹사이트가 아니라서 주소를 넣을 수 없습니다.', 'The tab you are looking at is not a website, so there is no site to fill in.'));
    } catch (e) {
      setError(t(`지금 탭의 주소를 읽지 못했습니다: ${(e as Error).message}`, `Could not read the current tab's address: ${(e as Error).message}`));
    }
  };
  return (
    <form className="rule-form" data-testid="rule-form" onSubmit={(e) => void submit(e)}>
      <label className="small">
        {t('사이트', 'Site')}
        <span className="row tight">
          <input data-testid="rule-site" name="site" maxLength={300} value={draft.site} placeholder="https://example.com · *.example.com" onChange={(e) => setDraft({ ...draft, site: e.target.value })} />
          {currentSite && (
            <button type="button" className="ghost small-btn" data-testid="rule-site-current" title={t('지금 보고 있는 탭의 사이트 주소를 넣습니다', 'Fills in the site of the tab you are looking at')} onClick={() => void fillCurrent(currentSite)}>
              {t('현재 탭', 'Current tab')}
            </button>
          )}
        </span>
      </label>
      <label className="small">
        {t('버튼 이름에 들어 있는 글자', "Text in the button's name")}
        <input data-testid="rule-text" name="text" maxLength={MAX_RULE_TEXT} value={draft.text} placeholder={t('예: 구독', 'e.g. Subscribe')} onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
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
        <button type="submit" className="small-btn" data-testid="rule-save" disabled={busy}>
          {t('저장', 'Save')}
        </button>
      </div>
    </form>
  );
}

interface UserRulesListProps {
  rules: readonly UserRule[];
  onSave: (draft: Draft) => Promise<SaveRuleResult>;
  onRemove: (id: string) => Promise<void>;
  /** Offers "Current tab" beside the site field. */
  currentSite?: CurrentSite;
}

/** The user's own button rules: listed, added, edited and deleted here, and nowhere else. */
export function UserRulesList({ rules, onSave, onRemove, currentSite }: UserRulesListProps) {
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
        <small className="muted">
          {t('버튼별 규칙', 'Button rules')}
          <Info>
            {t(
              '확인이 필요한 버튼(결제·삭제·보내기 등)에만, 단계보다 먼저 적용됩니다. 그중 "항상 거절"이 가장 앞섭니다. "바로 실행" 규칙은 그 글자가 뜻하는 것보다 무거운 버튼(예: "확인" 규칙으로 결제 버튼)은 통과시키지 않고, 비밀번호·카드 양식과 데이터를 바꾸는 재전송은 규칙으로도 바로 실행되지 않습니다. 버튼 이름은 페이지가 정하므로 이름 맞추기는 완벽하지 않습니다.',
              'Applied only to buttons that need a confirmation (pay, delete, send…), before the level; "Always refuse" comes first among them. A run-right-away rule never lets through a button heavier than its text names (an "OK" rule does not release a pay button), and password and card forms and resends that change data never run right away by a rule. Button names come from the page, so name matching is best effort.',
            )}
          </Info>
        </small>
        <span className="spacer" />
        {editing === null && (
          <button type="button" className="ghost small-btn" data-testid="rule-add" onClick={() => setEditing('')}>
            {t('규칙 추가', 'Add rule')}
          </button>
        )}
      </div>
      {editing === '' && <RuleForm initial={EMPTY} onSave={onSave} onCancel={() => setEditing(null)} currentSite={currentSite} />}
      {rules.map((rule) =>
        editing === rule.id ? (
          <RuleForm key={rule.id} initial={rule} onSave={onSave} onCancel={() => setEditing(null)} currentSite={currentSite} />
        ) : (
          <div key={rule.id} className="card-head allowed-site" data-testid="rule-row">
            <span className="allowed-site-host">
              {rule.site} · “{shownText(rule.text)}”{rule.exact && <span className="pill plain">{t('이름 전체', 'whole name')}</span>} · <b>{effectName(rule.effect)}</b>
            </span>
            <span className="spacer" />
            <button type="button" className="ghost small-btn" data-testid="rule-edit" aria-label={t(`규칙 수정: ${rule.site} "${shownText(rule.text)}"`, `Edit rule: ${rule.site} "${shownText(rule.text)}"`)} onClick={() => setEditing(rule.id)}>
              {t('수정', 'Edit')}
            </button>
            <button type="button" className="ghost small-btn" data-testid="rule-delete" aria-label={t(`규칙 삭제: ${rule.site} "${shownText(rule.text)}"`, `Delete rule: ${rule.site} "${shownText(rule.text)}"`)} onClick={() => void remove(rule.id)}>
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
