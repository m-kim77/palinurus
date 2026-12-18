import { t } from '../../lib/i18n';
import type { FolderStatus } from '../../lib/projects/folders';
import { levelsAllowed } from '../../lib/projects/rights-change';
import type { FolderRightLevel } from '../../lib/projects/types';

const LEVELS: { level: FolderRightLevel; label: () => string }[] = [
  { level: 'off', label: () => t('사용 안 함', 'Not used') },
  { level: 'ro', label: () => t('읽기 전용', 'Read only') },
  { level: 'rw', label: () => t('읽기 및 쓰기', 'Read and write') },
];

export const levelName = (level: FolderRightLevel): string => (LEVELS.find((l) => l.level === level) ?? LEVELS[0]).label();

function unavailableText(status: FolderStatus): string {
  switch (status) {
    case 'needs-allow':
      return t('Chrome이 폴더 접근을 거뒀습니다.', 'Chrome took the folder access back.');
    case 'cli-only':
      return t('CLI 폴더라 채팅에는 쓸 수 없습니다.', 'A CLI folder: not usable in chat.');
    case 'chat-only':
      return t('채팅 폴더라 CLI에는 줄 수 없습니다. CLI용으로 다시 추가하세요.', 'A chat folder: it cannot be given to a CLI. Add it again for the CLI.');
    default:
      return t('연결이 끊겼습니다.', 'Disconnected.');
  }
}

interface Props {
  rowId: string;
  label: string;
  level: FolderRightLevel;
  /** What the session has now: while it runs, nothing above this can be picked. */
  current: FolderRightLevel;
  running: boolean;
  status: FolderStatus;
  onChange: (level: FolderRightLevel) => void;
  onAllow: () => void;
}

/** One folder of the rights sheet: its name and the three choices. A folder that is not there or not allowed can only be 'off'. */
export function FolderRightRow({ rowId, label, level, current, running, status, onChange, onAllow }: Props) {
  const usable = status === 'ok';
  const allowed = levelsAllowed(current, running);
  return (
    <fieldset className="ss-frow" data-testid="rights-folder" data-folder={rowId}>
      <legend className="ell">📁 {label}</legend>
      {usable ? (
        <div className="ss-frow-levels" role="radiogroup" aria-label={label}>
          {LEVELS.map(({ level: l, label: text }) => (
            <label key={l} className={l === level ? 'on' : ''}>
              <input type="radio" name={`rights-${rowId}`} checked={l === level} disabled={!allowed.includes(l)} data-testid={`rights-${rowId}-${l}`} onChange={() => onChange(l)} />
              {text()}
            </label>
          ))}
        </div>
      ) : (
        <div className="ss-frow-levels">
          <span className="muted small" data-testid="rights-folder-unavailable">
            {unavailableText(status)}
          </span>
          {status === 'needs-allow' && (
            <button type="button" className="ghost small-btn" data-testid="rights-folder-allow" onClick={onAllow}>
              {t('다시 허용', 'Allow again')}
            </button>
          )}
        </div>
      )}
    </fieldset>
  );
}
