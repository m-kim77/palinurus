import { useState } from 'react';
import { consoleLog, type ConsoleEntry } from '../../../lib/browser/console';
import { formatConsole } from '../../../lib/browser/net-copy';
import { shortUrl } from '../../../lib/browser/network';
import { t } from '../../../lib/i18n';
import { messageGroups } from './console-groups';
import { ConsolePrompt } from './ConsolePrompt';
import { MaskToggle, useCopy } from './shared';

/** The console messages recorded for the tab being watched (all tabs when there is none). */
export function consoleRowsFor(tabId?: number): ConsoleEntry[] {
  return consoleLog.entries.filter((e) => tabId == null || e.tabId === tabId);
}

interface ConsoleViewProps {
  target: chrome.tabs.Tab | null;
  /** Messages kept from an automation case; shown in place of the live list. */
  saved?: ConsoleEntry[];
  /** Whether the copy hides credentials that appear in messages. */
  mask: boolean;
  onMaskChange: (mask: boolean) => void;
}

export function ConsoleView({ target, saved, mask, onMaskChange }: ConsoleViewProps) {
  const [filter, setFilter] = useState('');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const copier = useCopy();
  const all = saved ?? consoleRowsFor(target?.id);
  const f = filter.trim().toLowerCase();
  const matches = (e: ConsoleEntry) => (!errorsOnly || e.level === 'error') && (!f || e.text.toLowerCase().includes(f) || (e.url ?? '').toLowerCase().includes(f) || (e.actionLabel ?? '').toLowerCase().includes(f));
  const rows = all.filter(matches);

  return (
    <div className="network">
      <div className="n-tools">
        <input className="grow mono" placeholder={t('메시지·파일·동작 필터', 'Filter: message, file, action')} aria-label={t('필터', 'Filter')} value={filter} onChange={(e) => setFilter(e.target.value)} data-testid="console-filter" />
        <button className={`ghost${errorsOnly ? ' active-btn' : ''}`} aria-pressed={errorsOnly} onClick={() => setErrorsOnly(!errorsOnly)} data-testid="console-errors-only">
          {t('오류만', 'Errors only')}
        </button>
        <button className="ghost" disabled={!rows.length} data-testid="console-copy" onClick={() => copier.copy(formatConsole(rows, { mask }), t(`${rows.length}줄을 복사했습니다`, `Copied ${rows.length} line${rows.length === 1 ? '' : 's'}`))}>
          {t('모두 복사', 'Copy all')}
        </button>
        <button className="ghost" hidden={!!saved} onClick={() => consoleLog.clear()} data-testid="console-clear">
          {t('지우기', 'Clear')}
        </button>
      </div>
      <div className="n-note">
        <span className={`small grow ${copier.failed ? 'bad' : 'muted'}`} role="status" data-testid="console-copy-note">
          {copier.note || t(`${rows.length}줄`, `${rows.length} line${rows.length === 1 ? '' : 's'}`)}
        </span>
        <MaskToggle mask={mask} onChange={onMaskChange} testId="console-mask" />
      </div>
      <div className="grid console" data-testid="console-log">
        {messageGroups(all).filter(({ item }) => matches(item)).map(({ item: e, count }) => (
          <div key={e.id} className={`c-row mono ${e.level}`} data-testid="console-row">
            <span className="c-mark">
              <span aria-hidden="true">{e.level === 'error' ? '✕' : '!'}</span>
              <span className="sr-only">{e.level === 'error' ? t('오류', 'Error') : t('경고', 'Warning')}</span>
            </span>
            <span className="c-text">
              {count > 1 && <span className="console-count" data-testid="console-count">{count}</span>}
              {e.text}
              <span className="c-meta">
                {e.url ? ` ${shortUrl(e.url, 48)}${e.line ? `:${e.line}` : ''}` : ''}
                {e.actionLabel ? ` · ${e.actionLabel}` : ''}
              </span>
            </span>
          </div>
        ))}
        {!rows.length && (
          <p className="g-empty">
            {all.length
              ? t('필터에 맞는 메시지가 없습니다.', 'No messages match the filter.')
              : t('페이지 오류나 경고가 없습니다.', 'No page errors or warnings.')}
          </p>
        )}
      </div>
      {!saved && <ConsolePrompt key={`${target?.id}:${target?.url}`} target={target} />}
    </div>
  );
}
