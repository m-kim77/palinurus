import { useEffect, useState } from 'react';
import { t } from '../../lib/i18n';
import { loadUsageRecords, USAGE_STORAGE_KEY } from '../../lib/usage/store';
import type { UIItem } from '../components/chatItems';
import { balanceNote, monthTokens, usageLine } from './chat-usage';

/**
 * The direct chat's line under the composer (session-screen §5.2): an API connection shows this conversation's
 * tokens and this month's; a local one says it is free and how fast the last answer was. Opening the API line
 * says where to look up a balance (Palinurus never reads one).
 */
export function ChatUsageLine({ items, local }: { items: readonly UIItem[]; local: boolean }) {
  const [month, setMonth] = useState(0);
  const [open, setOpen] = useState(false);
  // Read now and whenever the usage store changes (a run's record is written as it ends).
  useEffect(() => {
    if (local) return;
    let live = true;
    const read = () =>
      loadUsageRecords().then(
        (records) => live && setMonth(monthTokens(records)),
        () => undefined,
      );
    void read();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[USAGE_STORAGE_KEY]) void read();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => {
      live = false;
      chrome.storage.onChanged.removeListener(onChange);
    };
  }, [local]);
  const line = usageLine({ local, items, month });
  return (
    <div className="chat-usage" data-testid="chat-usage" data-local={local || undefined}>
      {local ? (
        <span data-testid="chat-usage-line">{line}</span>
      ) : (
        <>
          <button type="button" data-testid="chat-usage-line" aria-expanded={open} title={t('누르면 잔액 안내', 'Click for a note on balances')} onClick={() => setOpen((v) => !v)}>
            {line}
          </button>
          {open && <p data-testid="chat-usage-note">{balanceNote()}</p>}
        </>
      )}
    </div>
  );
}
