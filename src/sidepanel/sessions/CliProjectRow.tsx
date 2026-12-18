/**
 * The project row of a CLI session (session-screen §2 item 4, §6.3): the project and how many folders the session may use,
 * with the folder-protection status (🟢🟠🔴) beside it. In the start form it opens the rights sheet; on a started session it only
 * shows what the session has, since a CLI reads its rules at start (cli-sandbox §3). A direct chat's row never has a status.
 */
import { t } from '../../lib/i18n';
import type { ProtectionStatus } from '../../lib/native/protocol';
import { protectionMark } from '../terminal-protection';
import { ProtectionLine } from './ProtectionLine';

interface Props {
  compact?: boolean;
  /** False for a session this panel did not start (after a reload): its project and rights are not known, only its protection status. */
  known: boolean;
  /** The project's name, or undefined for "프로젝트 없음". */
  projectName?: string;
  folderCount: number;
  internet: boolean;
  protection?: ProtectionStatus;
  agentName: string;
  /** Absent: the row only shows (a started session). */
  onOpen?: () => void;
}

export function CliProjectRow({ compact, known, projectName, folderCount, internet, protection, agentName, onOpen }: Props) {
  const summary = !known ? t('폴더 보호', 'Folder protection') : projectName ? t(`${projectName} · 폴더 ${folderCount}개`, `${projectName} · ${folderCount} folders`) : t('프로젝트 없음', 'No project');
  const detail = (
    <>
      {!compact && <span aria-hidden>📁</span>}
      {(!compact || known || protection?.status !== 'green') && <span className="ell" data-testid="cli-project-summary">{summary}</span>}
      {known && (
        <span className="ss-project-detail ell" data-testid="cli-project-internet">
          {internet ? t('인터넷 켬', 'Internet on') : t('인터넷 끔', 'Internet off')}
        </span>
      )}
      {protection && protection.status !== 'none' && (
        <span className="ss-project-detail" data-testid="cli-project-protection" data-level={protection.status}>
          {compact && protection.status === 'green' ? <span style={{ color: 'var(--accent-text)' }}>{t('✓ 폴더 보호 적용', '✓ Folder protection on')}</span> : protectionMark(protection.status)}
        </span>
      )}
    </>
  );
  return (
    <div className="ss-project-col" data-testid="cli-project-row">
      <div className="ss-project">
        {onOpen ? (
          <button type="button" className="ss-project-main" data-testid="cli-project-open" aria-haspopup="dialog" title={t('폴더 권한 보기와 바꾸기', 'See and change folder rights')} onClick={onOpen}>
            {detail}
          </button>
        ) : (
          <span className="ss-project-main">{detail}</span>
        )}
      </div>
      {protection && protection.status !== 'none' && !(compact && protection.status === 'green') && <ProtectionLine status={protection} cliName={agentName} testId="cli-project-protection-detail" />}
    </div>
  );
}
