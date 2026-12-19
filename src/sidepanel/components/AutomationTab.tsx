import { useEffect, useState } from 'react';
import { runLock } from '../../lib/agent/runlock';
import { listRuns } from '../../lib/autopilot/store';
import type { FolderSource } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import type { Settings } from '../../lib/settings';
import type { ViewTarget } from '../hooks';
import { Automation } from './Automation';
import { Autopilot } from './autopilot/Autopilot';

interface AutomationTabProps {
  /** Whether the automation tab is the one shown. */
  tabVisible: boolean;
  settings: Settings;
  target: ViewTarget;
  folders: FolderSource[];
  onViewRequests: (id: string) => void;
  onOpenModels: () => void;
}

type Mode = 'autopilot' | 'test';

/** The automation tab's two modes. Both stay mounted, so a run and its results survive a look at the other. */
export function AutomationTab({ tabVisible, settings, target, folders, onViewRequests, onOpenModels }: AutomationTabProps) {
  const [mode, setMode] = useState<Mode>('test');
  const [busy, setBusy] = useState(runLock.busy);
  useEffect(() => runLock.subscribe(setBusy), []);
  useEffect(() => {
    // An autopilot job left unfinished is what the user comes back for.
    void listRuns().then(
      (runs) => runs[0] && runs[0].finished < runs[0].total && setMode('autopilot'),
      () => {
        /* no saved jobs can be read: stay on the site tests */
      },
    );
  }, []);

  return (
    <div className="auto-tab">
      <div className="seg auto-mode" role="group" aria-label={t('자동화 모드', 'Automation mode')}>
        <button aria-pressed={mode === 'autopilot'} className={mode === 'autopilot' ? 'on' : ''} disabled={busy && mode !== 'autopilot'} data-testid="auto-mode-autopilot" onClick={() => setMode('autopilot')}>
          {t('오토파일럿', 'Autopilot')}
        </button>
        <button aria-pressed={mode === 'test'} className={mode === 'test' ? 'on' : ''} disabled={busy && mode !== 'test'} data-testid="auto-mode-test" onClick={() => setMode('test')}>
          {t('사이트 테스트', 'Site tests')}
        </button>
      </div>
      <div className="auto-mode-body" hidden={mode !== 'autopilot'}>
        <Autopilot visible={tabVisible && mode === 'autopilot'} settings={settings} target={target} onViewRequests={onViewRequests} onOpenModels={onOpenModels} />
      </div>
      <div className="auto-mode-body" hidden={mode !== 'test'}>
        <Automation tabVisible={tabVisible && mode === 'test'} settings={settings} target={target} folders={folders} onViewRequests={onViewRequests} />
      </div>
    </div>
  );
}
