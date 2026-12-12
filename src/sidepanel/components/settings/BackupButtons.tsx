import { useRef, useState } from 'react';
import { applyPermissionsBackup, loadPermissionsBackup, reviewPermissions, validPermissionsBackup, type PermissionsBackup } from '../../../lib/autoallow/backup';
import { mergeImportedSuites, migrateAutomationStore, sanitizeSuitesForBackup } from '../../../lib/agent/suites';
import { t } from '../../../lib/i18n';
import { mergeImportedSettingsWithReview, prepareBackupSettings, type BackupImportReview, type BackupSecurityChange } from '../../../lib/settings-backup';
import type { Settings } from '../../../lib/settings';
import { Check } from './fields';

interface PendingBackupImport {
  review: BackupImportReview;
  automation: unknown;
  /** The permission level and button rules the file brings, applied only with the security changes. */
  permissions?: PermissionsBackup;
  /** Every security change: the settings' and the permissions'. */
  changes: BackupSecurityChange[];
}

export function BackupButtons({ settings, save }: { settings: Settings; save: (s: Settings) => Promise<void> }) {
  const [status, setStatus] = useState('');
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [pending, setPending] = useState<PendingBackupImport | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const exportAll = () =>
    exportFile().catch((e: unknown) => setStatus(`${t('내보내기 실패', 'Export failed')}: ${(e as Error).message}`));
  const exportFile = async () => {
    const rawAuto = (await chrome.storage.local.get('automation')).automation;
    const autoStore = rawAuto ? migrateAutomationStore(rawAuto) : undefined;
    const exportedSettings = prepareBackupSettings(settings, includeSecrets);
    const permissions = await loadPermissionsBackup();
    const data = {
      app: 'palinurus',
      version: 1,
      exportedAt: new Date().toISOString(),
      includesSecrets: includeSecrets,
      settings: exportedSettings,
      permissions,
      automation: autoStore
        ? {
            text: autoStore.text,
            startUrl: autoStore.startUrl,
            useStartUrl: autoStore.useStartUrl,
            activeSuiteId: autoStore.activeSuiteId,
            suites: sanitizeSuitesForBackup(autoStore.suites),
          }
        : undefined,
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `palinurus-settings-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  const applyImport = async (review: BackupImportReview, automationData: unknown, applySecurityChanges: boolean, permissions?: PermissionsBackup) => {
    try {
      const nextSettings = applySecurityChanges ? review.merged : review.safeMerged;
      const providerCount = applySecurityChanges ? review.importedProviders : review.safeImportedProviders;
      // The permissions first: if they cannot be written, nothing of the file is half applied.
      if (applySecurityChanges && permissions) await applyPermissionsBackup(permissions);
      await save(nextSettings);
      const autoObj = automationData && typeof automationData === 'object' ? (automationData as Record<string, unknown>) : undefined;
      const cases = typeof autoObj?.text === 'string' ? autoObj.text : '';
      const rawSuites = Array.isArray(autoObj?.suites) ? autoObj.suites : [];
      const hasValidSuites = rawSuites.some(
        (s: unknown) => s && typeof s === 'object' && (typeof (s as { name?: unknown }).name === 'string' || typeof (s as { text?: unknown }).text === 'string'),
      );
      if (cases || hasValidSuites) {
        const { automation } = await chrome.storage.local.get('automation');
        const mergedAuto = mergeImportedSuites(migrateAutomationStore(automation), automationData);
        await chrome.storage.local.set({ automation: mergedAuto });
      }
      setPending(null);
      setStatus(
        applySecurityChanges
          ? t(
              `불러왔습니다: 모델 연결 ${providerCount}개${cases || hasValidSuites ? ', 자동화 케이스' : ''}`,
              `Imported: ${providerCount} model connection${providerCount === 1 ? '' : 's'}${cases || hasValidSuites ? ', automation cases' : ''}`,
            )
          : t(
              `보안 설정을 제외하고 불러왔습니다: 모델 연결 ${providerCount}개${cases || hasValidSuites ? ', 자동화 케이스' : ''}`,
              `Imported without security changes: ${providerCount} model connection${providerCount === 1 ? '' : 's'}${cases || hasValidSuites ? ', automation cases' : ''}`,
            ),
      );
    } catch (e) {
      setPending(null);
      setStatus(`${t('불러오기 실패', 'Import failed')}: ${(e as Error).message}`);
    }
  };
  const importAll = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      if ((data?.app !== 'palinurus' && data?.app !== 'browser-pilot') || !data.settings || !Array.isArray(data.settings.providers)) {
        throw new Error(t('Palinurus 설정 파일이 아닙니다.', 'Not a Palinurus settings file.'));
      }
      const review = mergeImportedSettingsWithReview(settings, data.settings);
      const permissions = validPermissionsBackup(data.permissions);
      const changes = [...review.securityChanges, ...reviewPermissions(await loadPermissionsBackup(), permissions)];
      if (changes.length > 0) {
        setStatus('');
        setPending({ review, automation: data.automation, permissions, changes });
        return;
      }
      await applyImport(review, data.automation, true);
    } catch (e) {
      setPending(null);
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
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          data-testid="backup-import"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) importAll(f);
            e.target.value = '';
          }}
        />
        {status && <small className={status.startsWith(t('불러오기 실패', 'Import failed')) ? 'status bad' : 'status ok'}>{status}</small>}
      </div>
      {pending && (
        <div className="card" data-testid="backup-security-confirm">
          <strong>{t('보안 관련 설정 변경 확인', 'Confirm security-relevant changes')}</strong>
          <p className="hint small">
            {t(
              '이 백업 파일에는 보안에 영향을 주는 설정 변경이 포함되어 있습니다. 아래 항목을 함께 적용할지 선택하세요.',
              'This backup changes security-relevant settings. Choose whether to apply these changes or keep your current values.',
            )}
          </p>
          <ul className="hint small">
            {pending.changes.map((c, idx) => (
              <li key={`${c.kind}-${idx}`} data-testid="backup-security-change">
                {c.summary}
              </li>
            ))}
          </ul>
          <div className="row backup-confirm-actions">
            <button
              className="ghost small-btn"
              data-testid="backup-confirm-safe-only"
              onClick={() => void applyImport(pending.review, pending.automation, false)}
            >
              {t('보안 설정 유지하고 나머지 불러오기', 'Keep security settings & import rest')}
            </button>
            <button className="ghost small-btn" data-testid="backup-confirm-cancel" onClick={() => setPending(null)}>
              {t('취소', 'Cancel')}
            </button>
            <button
              className="danger small-btn"
              data-testid="backup-confirm-apply-all"
              onClick={() => void applyImport(pending.review, pending.automation, true, pending.permissions)}
            >
              {t('보안 변경 포함 적용', 'Apply all changes')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
