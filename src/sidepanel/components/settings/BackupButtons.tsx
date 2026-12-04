import { useRef, useState } from 'react';
import { t } from '../../../lib/i18n';
import { validSettingsFields, type Settings } from '../../../lib/settings';

export function BackupButtons({ settings, save }: { settings: Settings; save: (s: Settings) => Promise<void> }) {
  const [status, setStatus] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const exportAll = async () => {
    const automation = (await chrome.storage.local.get('automation')).automation as { text?: string; startUrl?: string; useStartUrl?: boolean } | undefined;
    const data = { app: 'palinurus', version: 1, exportedAt: new Date().toISOString(), settings, automation: automation ? { text: automation.text, startUrl: automation.startUrl, useStartUrl: automation.useStartUrl } : undefined };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `palinurus-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const importAll = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      if ((data?.app !== 'palinurus' && data?.app !== 'browser-pilot') || !data.settings || !Array.isArray(data.settings.providers)) throw new Error(t('Palinurus 설정 파일이 아닙니다.', 'Not a Palinurus settings file.'));
      // Only the fields of the right type come in; anything else keeps the current value.
      const incoming = validSettingsFields(data.settings);
      const providers = [...settings.providers];
      for (const p of incoming.providers) {
        const i = providers.findIndex((x) => x.id === p.id);
        if (i >= 0) providers[i] = p;
        else providers.push(p);
      }
      await save({
        ...settings,
        ...incoming,
        providers,
        activeProviderId: providers.some((p) => p.id === incoming.activeProviderId) ? incoming.activeProviderId : settings.activeProviderId ?? providers[0]?.id,
      });
      const cases = typeof data.automation?.text === 'string' ? data.automation.text : '';
      if (cases) {
        const { automation } = await chrome.storage.local.get('automation');
        const a = data.automation;
        await chrome.storage.local.set({
          automation: {
            ...(automation ?? {}),
            text: cases,
            ...(typeof a.startUrl === 'string' ? { startUrl: a.startUrl } : {}),
            ...(typeof a.useStartUrl === 'boolean' ? { useStartUrl: a.useStartUrl } : {}),
          },
        });
      }
      setStatus(
        t(
          `불러왔습니다: 모델 연결 ${incoming.providers.length}개${cases ? ', 자동화 케이스' : ''}`,
          `Imported: ${incoming.providers.length} model connection${incoming.providers.length === 1 ? '' : 's'}${cases ? ', automation cases' : ''}`,
        ),
      );
    } catch (e) {
      setStatus(`${t('불러오기 실패', 'Import failed')}: ${(e as Error).message}`);
    }
  };
  return (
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
  );
}
