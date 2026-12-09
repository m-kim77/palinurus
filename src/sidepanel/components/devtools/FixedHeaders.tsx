import { useEffect, useState } from 'react';
import { checkFixedHeaders, FIXED_HEADERS_KEY, loadFixedHeaders, NO_FIXED_HEADERS, normalizeFixedHeaders, saveFixedHeaders, scopeLabel, type FixedHeaders } from '../../../lib/browser/fixed-headers';
import { t } from '../../../lib/i18n';

/** The stored fixed headers, kept in step with storage, and a way to store new ones. */
export function useFixedHeaders(): { stored: FixedHeaders; store: (cfg: FixedHeaders) => Promise<void> } {
  const [stored, setStored] = useState<FixedHeaders>(NO_FIXED_HEADERS);
  useEffect(() => {
    loadFixedHeaders()
      .then(setStored)
      .catch(() => {});
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[FIXED_HEADERS_KEY]) setStored(normalizeFixedHeaders(changes[FIXED_HEADERS_KEY].newValue));
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);
  return { stored, store: saveFixedHeaders };
}

interface FixedHeadersBarProps {
  stored: FixedHeaders;
  onEdit: () => void;
  onOff: () => void;
}

/** Shown above the request table for as long as the headers are being added. */
export function FixedHeadersBar({ stored, onEdit, onOff }: FixedHeadersBarProps) {
  if (!stored.enabled) return null;
  return (
    <div className="fixed-bar" data-testid="fixed-headers-bar">
      <span className="grow ell" title={stored.headers.map((h) => h.name).join(', ')}>
        {t(`고정 헤더 켜짐 · ${scopeLabel(stored.scope)} · ${stored.headers.length}개`, `Fixed headers on · ${scopeLabel(stored.scope)} · ${stored.headers.length}`)}
      </span>
      <button className="link" onClick={onEdit} data-testid="fixed-headers-edit">
        {t('고치기', 'Edit')}
      </button>
      <button className="link" onClick={onOff} data-testid="fixed-headers-off">
        {t('끄기', 'Turn off')}
      </button>
    </div>
  );
}

interface FixedHeadersPanelProps {
  stored: FixedHeaders;
  store: (cfg: FixedHeaders) => Promise<void>;
  /** Offered as the scope when none was written yet. */
  pageHost: string;
}

/** Editor for the fixed headers: a scope that must be filled in, and name/value rows. */
export function FixedHeadersPanel({ stored, store, pageHost }: FixedHeadersPanelProps) {
  const [draft, setDraft] = useState<FixedHeaders>(stored);
  const [error, setError] = useState('');
  useEffect(() => setDraft(stored), [stored]);

  const rows = draft.headers.length ? draft.headers : [{ name: '', value: '' }];
  const setRow = (i: number, patch: Partial<{ name: string; value: string }>) => setDraft({ ...draft, headers: rows.map((h, n) => (n === i ? { ...h, ...patch } : h)) });
  const apply = async (enabled: boolean) => {
    const next = { enabled, scope: draft.scope.trim(), headers: rows.map((h) => ({ name: h.name.trim(), value: h.value.trim() })).filter((h) => h.name || h.value) };
    const problem = enabled ? checkFixedHeaders(next) : null;
    if (problem) return setError(problem);
    try {
      await store(next);
      setError('');
    } catch (e) {
      setError(t(`적용하지 못했습니다: ${(e as Error).message}`, `Could not apply: ${(e as Error).message}`));
    }
  };

  return (
    <div className="fixed-edit" data-testid="fixed-headers-panel">
      <label className="field">
        <span>{t('적용 범위 (사이트 하나, 꼭 적어야 함)', 'Scope (one site, required)')}</span>
        <input
          className="mono"
          data-testid="fixed-headers-scope"
          value={draft.scope}
          placeholder={pageHost || 'api.example.com'}
          onChange={(e) => setDraft({ ...draft, scope: e.target.value })}
          spellCheck={false}
        />
      </label>
      {!draft.scope && pageHost && (
        <button className="link" onClick={() => setDraft({ ...draft, scope: pageHost })} data-testid="fixed-headers-use-page">
          {t(`지금 페이지 쓰기: ${pageHost}`, `Use this page: ${pageHost}`)}
        </button>
      )}
      {rows.map((h, i) => (
        <div className="fixed-row" key={i}>
          <input className="mono" aria-label={t('헤더 이름', 'Header name')} placeholder="X-Debug" value={h.name} onChange={(e) => setRow(i, { name: e.target.value })} spellCheck={false} data-testid="fixed-headers-name" />
          <input className="mono grow" aria-label={t('헤더 값', 'Header value')} placeholder={t('값', 'value')} value={h.value} onChange={(e) => setRow(i, { value: e.target.value })} spellCheck={false} data-testid="fixed-headers-value" />
          <button className="ghost" aria-label={t('이 헤더 빼기', 'Remove this header')} onClick={() => setDraft({ ...draft, headers: rows.filter((_, n) => n !== i) })}>
            ×
          </button>
        </div>
      ))}
      <div className="n-panel-row">
        <button className="ghost" onClick={() => setDraft({ ...draft, headers: [...rows, { name: '', value: '' }] })} data-testid="fixed-headers-add">
          {t('+ 헤더', '+ Header')}
        </button>
        <span className="spacer" />
        {stored.enabled && (
          <button className="ghost" onClick={() => apply(false)}>
            {t('끄기', 'Turn off')}
          </button>
        )}
        <button className="primary" onClick={() => apply(true)} data-testid="fixed-headers-apply">
          {stored.enabled ? t('바꾼 내용 적용', 'Apply changes') : t('켜기', 'Turn on')}
        </button>
      </div>
      {error && (
        <div className="status bad" data-testid="fixed-headers-error">
          {error}
        </div>
      )}
      <p className="muted small">
        {t(
          '켜져 있는 동안 이 사이트(하위 도메인 포함)로 가는 모든 요청에 이 헤더가 붙습니다. 패널을 닫아도 유지되고, 이 컴퓨터에만 저장되며 설정 백업에는 들어가지 않습니다.',
          'While on, every request to this site (subdomains included) carries these headers. They stay on with the panel closed, are stored on this computer only, and are left out of a settings backup.',
        )}
      </p>
    </div>
  );
}
