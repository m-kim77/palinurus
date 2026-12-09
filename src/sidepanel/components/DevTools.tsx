import { useState } from 'react';
import { t } from '../../lib/i18n';
import type { Settings } from '../../lib/settings';
import { ConsoleView, consoleRowsFor } from './devtools/ConsoleView';
import { NetworkView } from './devtools/NetworkView';
import { useLogs } from './devtools/shared';

interface DevToolsProps {
  target: chrome.tabs.Tab | null;
  settings: Settings;
  save: (s: Settings) => void;
}

/** What the page sent and logged while it was being watched: the network list and the console. */
export function DevTools({ target, settings, save }: DevToolsProps) {
  useLogs();
  const [view, setView] = useState<'network' | 'console'>('network');
  // One switch for every copy and saved file of the tab; on until the user turns it off.
  const [mask, setMask] = useState(true);
  const consoleRows = consoleRowsFor(target?.id);
  const errors = consoleRows.filter((e) => e.level === 'error').length;

  return (
    <div className="devtools">
      <div className="seg dev-seg" role="group" aria-label={t('개발자 도구 화면', 'Developer tools view')}>
        <button aria-pressed={view === 'network'} className={view === 'network' ? 'on' : ''} onClick={() => setView('network')} data-testid="devtools-network">
          {t('네트워크', 'Network')}
        </button>
        <button aria-pressed={view === 'console'} className={view === 'console' ? 'on' : ''} onClick={() => setView('console')} data-testid="devtools-console">
          {t('콘솔', 'Console')}
          {consoleRows.length > 0 && <span className={`seg-count${errors ? ' bad' : ''}`}>{consoleRows.length}</span>}
        </button>
      </div>
      {/* Both stay mounted: a filter or a selected request survives a look at the other list. */}
      <div className="dev-view" hidden={view !== 'network'}>
        <NetworkView target={target} grouped={settings.groupNetworkByAction !== false} onGroupedChange={(on) => save({ ...settings, groupNetworkByAction: on })} mask={mask} onMaskChange={setMask} />
      </div>
      <div className="dev-view" hidden={view !== 'console'}>
        <ConsoleView target={target} mask={mask} onMaskChange={setMask} />
      </div>
    </div>
  );
}
