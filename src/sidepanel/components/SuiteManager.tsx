import { useEffect, useState } from 'react';
import { parseCases } from '../../lib/agent/batch';
import type { AutomationSuite } from '../../lib/agent/suites';
import { t } from '../../lib/i18n';

interface SuiteManagerProps {
  suites: AutomationSuite[];
  active: AutomationSuite;
  disabled: boolean;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (name: string) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  /** Shown on the line next to the suite picker. */
  children?: React.ReactNode;
  /** More entries for the ⋯ menu (e.g. saving and loading the cases as a file). */
  menuExtra?: React.ReactNode;
}

/** One line: which suite is open, and behind ⋯ what can be done with it. */
export function SuiteManager({ suites, active, disabled, onSelect, onCreate, onRename, onDuplicate, onDelete, children, menuExtra }: SuiteManagerProps) {
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [draftName, setDraftName] = useState('');

  useEffect(() => {
    setRenaming(false);
    setMenuOpen(false);
  }, [active.id, disabled]);

  const beginRename = () => {
    if (disabled) return;
    setDraftName(active.name);
    setMenuOpen(false);
    setRenaming(true);
  };

  const commitRename = () => {
    if (disabled) return;
    const trimmed = draftName.trim();
    if (trimmed && trimmed !== active.name) onRename(trimmed);
    setRenaming(false);
  };

  const choose = (action: () => void) => () => {
    setMenuOpen(false);
    action();
  };

  return (
    // Escape closes the menu from the ⋯ button too, where focus stays after a mouse click opens it.
    <div className="suite-bar" data-testid="suite-manager" onKeyDown={(e) => e.key === 'Escape' && menuOpen && setMenuOpen(false)}>
      <div className="suite-line">
        {renaming ? (
          <>
            <input
              className="grow"
              data-testid="suite-name-input"
              value={draftName}
              disabled={disabled}
              aria-label={t('스위트 이름', 'Suite name')}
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
            <select className="suite-select" data-testid="suite-select" value={active.id} disabled={disabled} onChange={(e) => onSelect(e.target.value)} title={t('자동화 스위트 선택', 'Select automation suite')}>
              {suites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({parseCases(s.text).length})
                </option>
              ))}
            </select>
            {children}
            <button className={`ghost${menuOpen ? ' active-btn' : ''}`} data-testid="suite-menu" aria-expanded={menuOpen} aria-label={t('스위트 메뉴', 'Suite menu')} title={t('스위트 메뉴', 'Suite menu')} onClick={() => setMenuOpen((v) => !v)}>
              ⋯
            </button>
          </>
        )}
      </div>
      {menuOpen && !renaming && (
        <div className="suite-menu" data-testid="suite-menu-items">
          <button className="ghost" data-testid="suite-add" disabled={disabled} onClick={choose(onCreate)}>
            {t('＋ 새 스위트', '＋ New suite')}
          </button>
          <button className="ghost" data-testid="suite-rename" disabled={disabled} onClick={beginRename}>
            {t('이름 바꾸기', 'Rename')}
          </button>
          <button className="ghost" data-testid="suite-duplicate" disabled={disabled} onClick={choose(onDuplicate)}>
            {t('복제', 'Duplicate')}
          </button>
          {menuExtra}
          <button className="danger" data-testid="suite-delete" disabled={disabled || suites.length <= 1} onClick={choose(onDelete)}>
            {t('스위트 삭제', 'Delete suite')}
          </button>
        </div>
      )}
    </div>
  );
}
