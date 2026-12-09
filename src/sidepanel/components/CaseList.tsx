import { useEffect, useState } from 'react';
import type { BatchCase } from '../../lib/agent/batch';
import { caseBlocks, readOptionLines, setCaseOptions, withLf, type CaseOptions } from '../../lib/agent/case-options';
import type { ResetMode } from '../../lib/agent/suites';
import { t } from '../../lib/i18n';

interface CaseListProps {
  /** The suite text the cases were parsed from. */
  text: string;
  cases: BatchCase[];
  /** What a case gets when it has no option of its own. */
  suiteStartUrl: string;
  suiteReset: ResetMode;
  disabled: boolean;
  onChange: (text: string) => void;
}

function resetName(mode: ResetMode | undefined): string {
  return mode === 'clear-site-data' ? t('사이트 데이터 비우기', 'clear site data') : mode === 'setup-once' ? t('준비 케이스 1회', 'setup case once') : t('없음', 'none');
}

/** The options as written in the suite text (variables not filled in), so saving does not expand them. */
function writtenOptions(rawText: string, index: number): { options: CaseOptions; error?: string } {
  const text = withLf(rawText);
  const block = caseBlocks(text)[index];
  if (!block) return { options: {} };
  const { options, error } = readOptionLines(text.slice(block.start, block.end).split('\n'));
  return { options, error };
}

/** The cases as a list: pressing one opens that case's own options, which are saved as "@옵션" lines in its text. */
export function CaseList({ text, cases, suiteStartUrl, suiteReset, disabled, onChange }: CaseListProps) {
  const [open, setOpen] = useState<number | null>(null);
  const [startDraft, setStartDraft] = useState('');
  const opened = open != null && open < cases.length ? writtenOptions(text, open) : null;
  const writtenStart = opened?.options.startUrl ?? '';

  useEffect(() => {
    setStartDraft(writtenStart);
  }, [open, writtenStart]);

  if (!cases.length) {
    return (
      <p className="g-empty" data-testid="case-list-empty">
        {t('아직 케이스가 없습니다. "글"로 바꿔서 케이스를 적으세요.', 'No cases yet. Switch to "Text" and write some.')}
      </p>
    );
  }

  const change = (index: number, patch: Partial<CaseOptions>) => onChange(setCaseOptions(text, index, { ...writtenOptions(text, index).options, ...patch }));
  const commitStart = (index: number) => {
    if (startDraft.trim() !== writtenStart) change(index, { startUrl: startDraft.trim() || undefined });
  };

  return (
    <div className="case-list" data-testid="case-list">
      {cases.map((c, i) => {
        const isOpen = open === i;
        const o = c.options ?? {};
        return (
          <div key={c.id} className={`case-item${o.skip ? ' skip' : ''}`} data-testid="case-item">
            <button className="case-head" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : i)}>
              <span className="num muted">{i + 1}</span>
              <span className="case-title ell">{c.title}</span>
              {o.skip && <span className="pill plain">{t('건너뜀', 'skipped')}</span>}
              {o.startUrl && <span className="pill plain">{t('시작 주소', 'start')}</span>}
              {o.reset && <span className="pill plain">{t('초기화', 'reset')}</span>}
              {c.optionError && <span className="pill bad">{t('옵션 오류', 'option error')}</span>}
              <span className="chev" aria-hidden="true">
                {isOpen ? '▾' : '▸'}
              </span>
            </button>
            {isOpen && opened && (
              <div className="case-opts" data-testid="case-options">
                {(c.optionError ?? opened.error) && <div className="status bad">{c.optionError ?? opened.error}</div>}
                <label className="check">
                  <input type="checkbox" checked={!!opened.options.skip} disabled={disabled} onChange={(e) => change(i, { skip: e.target.checked || undefined })} data-testid="case-opt-skip" />
                  <span className="check-text">{t('전체 실행에서 건너뛰기', 'Skip in a full run')}</span>
                </label>
                <label className="field">
                  <span>{t('시작 주소', 'Start address')}</span>
                  <input
                    data-testid="case-opt-start"
                    value={startDraft}
                    disabled={disabled}
                    placeholder={suiteStartUrl ? t(`스위트 값: ${suiteStartUrl}`, `Suite value: ${suiteStartUrl}`) : t('스위트 값 사용 (지정 안 함)', 'Use the suite value (none set)')}
                    onChange={(e) => setStartDraft(e.target.value)}
                    onBlur={() => commitStart(i)}
                    onKeyDown={(e) => e.key === 'Enter' && commitStart(i)}
                  />
                </label>
                <label className="field">
                  <span>{t('이 케이스 전 초기화', 'Reset before this case')}</span>
                  <select
                    data-testid="case-opt-reset"
                    value={opened.options.reset ?? ''}
                    disabled={disabled}
                    onChange={(e) => change(i, { reset: e.target.value === 'none' || e.target.value === 'clear-site-data' ? e.target.value : undefined })}
                  >
                    <option value="">{t(`스위트 값 사용 (${resetName(suiteReset)})`, `Use the suite value (${resetName(suiteReset)})`)}</option>
                    <option value="none">{t('없음 (브라우저 상태 유지)', 'None (keep state)')}</option>
                    <option value="clear-site-data">{t('사이트 데이터 비우기 (쿠키·스토리지)', 'Clear site data (cookies & storage)')}</option>
                  </select>
                </label>
                <p className="muted small case-opts-note">{t('케이스 글 안에 "@옵션" 줄로 저장되어 .txt 내보내기에 그대로 들어갑니다.', 'Saved as "@option" lines in the case text, so they go into the .txt export.')}</p>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
