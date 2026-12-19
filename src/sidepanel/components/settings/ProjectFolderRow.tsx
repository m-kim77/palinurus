import { useCallback, useEffect, useState } from 'react';
import { loadStoredHandle, requestHandlePermission, type StoredHandle } from '../../../lib/files/store';
import { t } from '../../../lib/i18n';
import type { FolderRightLevel, ProjectFolder } from '../../../lib/projects/types';

type Status = 'checking' | 'ok' | 'needs-allow' | 'lost' | 'cli-only';

const LEVEL_NAME: Record<FolderRightLevel, () => string> = {
  off: () => t('사용 안 함', 'Not used'),
  ro: () => t('읽기 전용', 'Read only'),
  rw: () => t('읽기 및 쓰기', 'Read and write'),
};

async function statusOf(folder: ProjectFolder): Promise<{ status: Status; stored?: StoredHandle }> {
  if (!folder.handleId) return { status: 'cli-only' };
  const stored = await loadStoredHandle(folder.handleId);
  if (!stored) return { status: 'lost' };
  return { status: stored.permission === 'granted' ? 'ok' : 'needs-allow', stored };
}

interface Props {
  folder: ProjectFolder;
  label: string;
  /** What the user last applied to this folder in a session, if any. */
  remembered?: FolderRightLevel;
  onRemove: () => void;
}

export function ProjectFolderRow({ folder, label, remembered, onRemove }: Props) {
  const [state, setState] = useState<{ status: Status; stored?: StoredHandle }>({ status: 'checking' });
  const check = useCallback(async () => setState(await statusOf(folder)), [folder]);

  useEffect(() => {
    void check();
  }, [check]);

  const allowAgain = async () => {
    if (state.stored) await requestHandlePermission(state.stored.handle);
    await check();
  };

  return (
    <div className="proj-folder" data-testid="project-folder">
      <span className="proj-folder-name">📁 {label}</span>
      <span className="tag" data-testid="project-folder-rights">
        {remembered && remembered !== 'off' ? t(`지난 세션: ${LEVEL_NAME[remembered]()}`, `Last session: ${LEVEL_NAME[remembered]()}`) : LEVEL_NAME.off()}
      </span>
      {state.status === 'needs-allow' && (
        <button data-testid="project-folder-allow" onClick={allowAgain}>
          {t('다시 허용', 'Allow again')}
        </button>
      )}
      {state.status === 'lost' && (
        <span className="tag" data-testid="project-folder-lost" title={t('이 브라우저에서 폴더 연결이 지워졌습니다. 지우고 다시 추가하세요.', 'The folder link is gone from this browser. Remove it and add it again.')}>
          {t('연결 끊김', 'Disconnected')}
        </span>
      )}
      {state.status === 'cli-only' && <span className="tag">{t('CLI 폴더', 'CLI folder')}</span>}
      <button className="ghost" onClick={onRemove} aria-label={t(`${label} 빼기`, `Remove ${label}`)} data-testid="project-folder-remove">
        ×
      </button>
    </div>
  );
}
