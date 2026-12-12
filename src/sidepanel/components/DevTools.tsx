import { useState } from 'react';
import { t } from '../../lib/i18n';
import type { SavedRequests } from '../../lib/netruns/store';
import { rawRequestSites, type Settings } from '../../lib/settings';
import { resendStore } from '../../lib/resend/store';
import { ConsoleView, consoleRowsFor } from './devtools/ConsoleView';
import { InterceptView, useIntercept } from './devtools/InterceptView';
import { NetworkView } from './devtools/NetworkView';
import { ResendView } from './devtools/ResendView';
import { IdentitiesPanel } from './devtools/IdentitiesPanel';
import { useLogs } from './devtools/shared';

interface DevToolsProps {
  target: chrome.tabs.Tab | null;
  settings: Settings;
  save: (s: Settings) => void;
  /** Requests kept from an automation case, shown in place of the live log. */
  saved?: SavedRequests | 'missing' | null;
  onCloseSaved?: () => void;
  view: DevView;
  onView: (view: DevView) => void;
}

export type DevView = 'network' | 'console' | 'resend' | 'intercept';

/** What the page sent and logged while it was being watched (network, console), and the two tools for the person at the panel: resend and intercept. */
export function DevTools({ target, settings, save, saved, onCloseSaved, view, onView: setView }: DevToolsProps) {
  useLogs();
  const intercept = useIntercept();
  // One switch for every copy and saved file of the tab; on until the user turns it off.
  const [mask, setMask] = useState(true);
  const set = saved && saved !== 'missing' ? saved : null;
  const consoleRows = set ? set.console : consoleRowsFor(target?.id);
  const errors = consoleRows.filter((e) => e.level === 'error').length;

  return (
    <div className="devtools">
      {saved && (
        <div className="saved-bar" data-testid="saved-requests-bar">
          <span className="grow ell">
            {set
              ? t(`저장된 요청 · ${set.title} · ${new Date(set.savedAt).toLocaleString()}`, `Saved requests · ${set.title} · ${new Date(set.savedAt).toLocaleString()}`)
              : t('이 케이스의 저장된 요청은 지워졌습니다.', 'The saved requests of this case were deleted.')}
          </span>
          <button className="link" onClick={onCloseSaved} data-testid="saved-requests-close">
            {t('결과로 돌아가기', 'Back to results')}
          </button>
        </div>
      )}
      <div className="seg dev-seg" role="group" aria-label={t('개발자 도구 화면', 'Developer tools view')}>
        <button aria-pressed={view === 'network'} className={view === 'network' ? 'on' : ''} onClick={() => setView('network')} data-testid="devtools-network">
          {t('네트워크', 'Network')}
        </button>
        <button aria-pressed={view === 'console'} className={view === 'console' ? 'on' : ''} onClick={() => setView('console')} data-testid="devtools-console">
          {t('콘솔', 'Console')}
          {consoleRows.length > 0 && <span className={`seg-count${errors ? ' bad' : ''}`}>{consoleRows.length}</span>}
        </button>
        <button aria-pressed={view === 'resend'} className={view === 'resend' ? 'on' : ''} onClick={() => setView('resend')} data-testid="devtools-resend">
          {t('다시 보내기', 'Resend')}
        </button>
        <button aria-pressed={view === 'intercept'} className={view === 'intercept' ? 'on' : ''} onClick={() => setView('intercept')} data-testid="devtools-intercept">
          {t('가로채기', 'Intercept')}
          {intercept.on && <span className={`seg-count${intercept.queue.length ? ' bad' : ''}`}>{intercept.queue.length}</span>}
        </button>
      </div>
      {/* Both stay mounted: a filter or a selected request survives a look at the other list. */}
      <div className="dev-view" hidden={view !== 'network'}>
        <NetworkView
          key={set ? set.id : 'live'}
          saved={set?.entries}
          target={target}
          grouped={settings.groupNetworkByAction !== false}
          onGroupedChange={(on) => save({ ...settings, groupNetworkByAction: on })}
          mask={mask}
          onMaskChange={setMask}
          rawSites={rawRequestSites(settings)}
          onResend={(entry) => {
            resendStore.load(entry);
            setView('resend');
          }}
        />
      </div>
      <div className="dev-view" hidden={view !== 'console'}>
        <ConsoleView key={set ? set.id : 'live'} saved={set?.console} target={target} mask={mask} onMaskChange={setMask} />
      </div>
      {view === 'resend' && (
        <div className="dev-view">
          <ResendView />
          {settings.toolGroups?.recon && <IdentitiesPanel target={target} />}
        </div>
      )}
      {view === 'intercept' && (
        <div className="dev-view">
          <InterceptView target={target} />
        </div>
      )}
    </div>
  );
}
