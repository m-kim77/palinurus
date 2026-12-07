import { useEffect, useState } from 'react';
import { parseCases } from '../../lib/agent/batch';
import type { AutomationSuite, ResetMode } from '../../lib/agent/suites';
import { t } from '../../lib/i18n';

export function SuiteManager({
  suites,
  active,
  disabled,
  onSelect,
  onCreate,
  onRename,
  onDuplicate,
  onDelete,
  onResetModeChange,
  onSetupCaseChange,
}: {
  suites: AutomationSuite[];
  active: AutomationSuite;
  disabled: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (name: string) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onResetModeChange: (mode: ResetMode) => void;
  onSetupCaseChange: (text: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');

  useEffect(() => {
    setRenaming(false);
  }, [active.id, disabled]);

  const beginRename = () => {
    if (disabled) return;
    setDraftName(active.name);
    setRenaming(true);
  };

  const commitRename = () => {
    if (disabled) return;
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== active.name) onRename(trimmed);
    setRenaming(false);
  };

  return (
    <div className="suite-bar" data-testid="suite-manager">
      <div className="row tight">
        {renaming ? (
          <>
            <input
              data-testid="suite-name-input"
              value={draftName}
              disabled={disabled}
              onChange={(e) => setDraftName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename();
                if (e.key === 'Escape') setRenaming(false);
              }}
              autoFocus
            />
            <button onClick={commitRename} disabled={disabled} data-testid="suite-name-save">
              {t('저장', 'Save')}
            </button>
            <button className="ghost" disabled={disabled} onClick={() => setRenaming(false)}>
              {t('취소', 'Cancel')}
            </button>
          </>
        ) : (
          <>
            <select
              className="suite-select"
              data-testid="suite-select"
              value={active.id}
              disabled={disabled}
              onChange={(e) => onSelect(e.target.value)}
              title={t('자동화 스위트 선택', 'Select automation suite')}
            >
              {suites.map((s) => {
                const count = parseCases(s.text).length;
                return (
                  <option key={s.id} value={s.id}>
                    {s.name} ({count})
                  </option>
                );
              })}
            </select>
            <button className="ghost" data-testid="suite-add" disabled={disabled} onClick={onCreate} title={t('새 스위트 만들기', 'Create a new suite')}>
              + {t('새 스위트', 'New')}
            </button>
            <button className="ghost" data-testid="suite-rename" disabled={disabled} onClick={beginRename} title={t('스위트 이름 바꾸기', 'Rename suite')}>
              {t('이름', 'Rename')}
            </button>
            <button className="ghost" data-testid="suite-duplicate" disabled={disabled} onClick={onDuplicate} title={t('현재 스위트 복제', 'Duplicate current suite')}>
              {t('복제', 'Copy')}
            </button>
            <button
              className="ghost"
              data-testid="suite-delete"
              disabled={disabled || suites.length <= 1}
              onClick={onDelete}
              title={t('스위트 삭제', 'Delete suite')}
            >
              {t('삭제', 'Del')}
            </button>
          </>
        )}
      </div>

      <div className="row tight suite-reset-row">
        <label className="small muted" htmlFor="auto-reset-mode">
          {t('케이스 전 초기화:', 'Before each case:')}
        </label>
        <select
          id="auto-reset-mode"
          data-testid="auto-reset-mode"
          value={active.resetMode}
          disabled={disabled}
          onChange={(e) => onResetModeChange(e.target.value as ResetMode)}
        >
          <option value="none">{t('없음 (브라우저 상태 유지)', 'None (keep state)')}</option>
          <option value="clear-site-data">{t('사이트 데이터 비우기 (쿠키·스토리지)', 'Clear site data (cookies & storage)')}</option>
          <option value="setup-once">{t('스위트 시작 시 준비 케이스 1회 실행', 'Run setup case once at suite start')}</option>
        </select>
      </div>

      {active.resetMode === 'setup-once' && (
        <textarea
          className="suite-setup-input"
          data-testid="auto-setup-case"
          rows={2}
          disabled={disabled}
          value={active.setupCase}
          onChange={(e) => onSetupCaseChange(e.target.value)}
          placeholder={t(
            '스위트 시작 시 1회 실행할 준비 단계 (예: {{vault:login_email}} / {{vault:login_pw}} 로 로그인한다)',
            'Setup step run once before cases (e.g. Sign in using {{vault:login_email}} / {{vault:login_pw}})',
          )}
        />
      )}
    </div>
  );
}
