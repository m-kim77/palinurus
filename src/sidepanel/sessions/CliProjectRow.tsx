/**
 * The project row of a CLI session (session-screen §2 item 4, §6.3): the project and how many folders the session may use,
 * with the folder-protection status (🟢🟠🔴) beside it. In the start form it opens the rights sheet; on a started session it only
 * shows what the session has, since a CLI reads its rules at start (cli-sandbox §3). A direct chat's row never has a status.
 */
import { t } from '../../lib/i18n';
import type { ProtectionStatus } from '../../lib/native/protocol';
import { protectionMark, protectionTooltip } from '../terminal-protection';
import './cli-project-row.css';

interface Props {
  compact?: boolean;
  /** Inside another bar (the start bar, the session line): no row of its own. */
  inline?: boolean;
  /** False for a session this panel did not start (after a reload): its project and rights are not known, only its protection status. */
  known: boolean;
  /** The project's name, or undefined for "프로젝트 없음". */
  projectName?: string;
  folderCount: number;
  protection?: ProtectionStatus;
  agentName: string;
  /** Absent: the row only shows (a started session). */
  onOpen?: () => void;
}

/**
 * The protection sign: 🟢🟠🔴 (compact green: a short "✓ 폴더 보호 적용"). It stays on screen; its title and reasons are its hover
 * text and its accessible name, so a warning costs no lines under the row. The full warning is in the rights sheet and in a refused start.
 */
function ProtectionSign({ status, agentName, compact }: { status: ProtectionStatus; agentName: string; compact?: boolean }) {
  const tooltip = protectionTooltip(status, agentName);
  const quietGreen = compact && status.status === 'green';
  return (
    <span className={`ss-protect-sign ${status.status}`} data-testid="cli-project-protection" data-level={status.status} role="img" title={tooltip} aria-label={tooltip}>
      {quietGreen ? t('✓ 폴더 보호 적용', '✓ Folder protection on') : protectionMark(status.status)}
    </span>
  );
}

export function CliProjectRow({ compact, inline, known, projectName, folderCount, protection, agentName, onOpen }: Props) {
  const shown = protection && protection.status !== 'none' ? protection : undefined;
  const summary = !known ? t('폴더 보호', 'Folder protection') : projectName ? t(`${projectName} · 폴더 ${folderCount}개`, `${projectName} · ${folderCount} folders`) : t('프로젝트 없음', 'No project');
  const detail = (
    <>
      {!compact && <span aria-hidden>📁</span>}
      {(!compact || known || protection?.status !== 'green') && <span className="ell" data-testid="cli-project-summary">{summary}</span>}
    </>
  );
  return (
    <div className={inline ? 'ss-project-inline' : 'ss-project-col'} data-testid="cli-project-row">
      <div className="ss-project">
        {onOpen ? (
          <button type="button" className="ss-project-main" data-testid="cli-project-open" aria-haspopup="dialog" title={t('폴더 권한 보기와 바꾸기', 'See and change folder rights')} onClick={onOpen}>
            {detail}
          </button>
        ) : (
          <span className="ss-project-main">{detail}</span>
        )}
        {shown && <ProtectionSign status={shown} agentName={agentName} compact={compact} />}
      </div>
    </div>
  );
}
