import { useRef, useState } from 'react';
import { t } from '../../../lib/i18n';
import { mergeImportedSettings, prepareBackupSettings } from '../../../lib/settings-backup';
import type { Settings } from '../../../lib/settings';
import { Check } from './fields';

export function BackupButtons({ settings, save }: { settings: Settings; save: (s: Settings) => Promise<void> }) {
  const [status, setStatus] = useState('');
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const exportAll = async () => {
    const automation = (await chrome.storage.local.get('automation')).automation as { text?: string; startUrl?: string; useStartUrl?: boolean; suites?: unknown[] } | undefined;
    const exportedSettings = prepareBackupSettings(settings, includeSecrets);
    const data = {
      app: 'palinurus',
      version: 1,
      exportedAt: new Date().toISOString(),
      includesSecrets: includeSecrets,
      settings: exportedSettings,
      automation: automation ? { text: automation.text, startUrl: automation.startUrl, useStartUrl: automation.useStartUrl, ...(automation.suites ? { suites: automation.suites } : {}) } : undefined,
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `palinurus-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const importAll = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      if ((data?.app !== 'palinurus' && data?.app !== 'browser-pilot') || !data.settings || !Array.isArray(data.settings.providers)) {
        throw new Error(t('Palinurus 설정 파일이 아닙니다.', 'Not a Palinurus settings file.'));
      }
      const { merged, importedProviders } = mergeImportedSettings(settings, data.settings);
      await save(merged);
      const cases = typeof data.automation?.text === 'string' ? data.automation.text : '';
      const rawSuites = Array.isArray(data.automation?.suites) ? data.automation.suites : [];
      const suites = rawSuites.filter((s: unknown) => s && typeof s === 'object' && (typeof (s as { name?: unknown }).name === 'string' || typeof (s as { text?: unknown }).text === 'string'));
      if (cases || suites.length) {
        const { automation } = await chrome.storage.local.get('automation');
        const a = data.automation;
        await chrome.storage.local.set({
          automation: {
            ...(automation ?? {}),
            ...(cases ? { text: cases } : {}),
            ...(suites.length ? { suites } : {}),
            ...(typeof a.startUrl === 'string' ? { startUrl: a.startUrl } : {}),
            ...(typeof a.useStartUrl === 'boolean' ? { useStartUrl: a.useStartUrl } : {}),
          },
        });
      }
      setStatus(
        t(
          `불러왔습니다: 모델 연결 ${importedProviders}개${cases || suites.length ? ', 자동화 케이스' : ''}`,
          `Imported: ${importedProviders} model connection${importedProviders === 1 ? '' : 's'}${cases || suites.length ? ', automation cases' : ''}`,
        ),
      );
    } catch (e) {
      setStatus(`${t('불러오기 실패', 'Import failed')}: ${(e as Error).message}`);
    }
  };
  return (
    <>
      <Check
        testId="backup-include-secrets"
        checked={includeSecrets}
        onChange={setIncludeSecrets}
        label={t('API 키·비밀값 포함', 'Include API keys & secrets')}
        desc={t(
          '꺼 두면 API 키, MCP 토큰, Brave 키를 빼고 저장합니다. 불러올 때 빠진 키는 기존 값을 유지합니다. 비밀값 보관함은 항상 제외됩니다.',
          'When off, API keys, MCP token and Brave key are omitted. Importing keeps existing keys for omitted entries. The secret vault is never included.',
        )}
      />
      <div className="row">
        <button className="ghost" onClick={exportAll} data-testid="backup-export">
          {t('내보내기 (.json)', 'Export (.json)')}
        </button>
        <button className="ghost" onClick={() => fileRef.current?.click()}>
          {t('불러오기', 'Import')}
        </button>
        <input ref={fileRef} type="file" accept="application/json,.json" hidden data-testid="backup-import" onChange={(e) => e.target.files?.[0] && importAll(e.target.files[0])} />
        {status && <small className={status.startsWith(t('불러오기 실패', 'Import failed')) ? 'status bad' : 'status ok'}>{status}</small>}
      </div>
    </>
  );
}
