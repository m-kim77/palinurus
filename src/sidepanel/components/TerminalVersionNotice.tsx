import { t } from '../../lib/i18n';
import { HELPER_INSTALL_CMD } from '../terminal';
import { CopyBlock } from './Bridge';

export function TerminalVersionNotice({ helperVersion, mismatch, testId }: {
  helperVersion?: string;
  mismatch?: string;
  testId: string;
}) {
  const extensionVersion = globalThis.chrome?.runtime?.getManifest?.().version;
  if (!helperVersion || (!mismatch && (!extensionVersion || extensionVersion === helperVersion))) return null;
  const displayVersion = extensionVersion ?? t('알 수 없음', 'Unknown');
  return (
    <div className="warn-box terminal-version-notice" data-testid={testId} role="status">
      <b>{t('확장과 헬퍼 버전이 다릅니다', 'Extension and helper versions differ')}</b>
      <p className="small">{t(
        `확장 ${displayVersion} · 헬퍼 ${helperVersion}`,
        `Extension ${displayVersion} · Helper ${helperVersion}`,
      )}</p>
      <p className="small">{t('확장이 최신인지 확인한 뒤 아래 명령으로 헬퍼를 업데이트하세요.', 'Check that the extension is up to date, then update the helper with this command.')}</p>
      <CopyBlock wrap testId={`${testId}-command`} text={HELPER_INSTALL_CMD} />
    </div>
  );
}
