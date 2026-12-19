/**
 * The project row of a direct chat (session-screen §2 item 4): the lane's project and how many of
 * its folders the session may use, or "프로젝트 없음". Pressing it opens the folder-rights sheet.
 * Behind the sessionScreen setting.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { refreshProjectFolders, requestHandlePermission, loadStoredHandle, type FolderSource } from '../../lib/files/store';
import { t } from '../../lib/i18n';
import { folderStatuses, type FolderStatus } from '../../lib/projects/folders';
import { folderLabels } from '../../lib/projects/registry';
import { own } from '../../lib/projects/validate';
import type { Project } from '../../lib/projects/types';
import { useProjects } from '../components/settings/useProjects';
import type { AppliedProject } from './applied-project';
import type { SessionRef } from './ui-state';
import { useAppliedProject } from './useAppliedProject';
import { levelName } from './FolderRightRow';
import { FolderRightsSheet } from './FolderRightsSheet';

interface Props {
  laneId: string;
  /** A run is in progress in this lane: rights can only be lowered. */
  running: boolean;
  connected: readonly FolderSource[];
  /**
   * Where the lane's rights are kept for a panel reload: a chat view's identity (null while it is not known
   * yet). Absent: not kept (an external MCP session, whose lane ends with the panel).
   */
  keepAs?: SessionRef | null;
  /** An external MCP session: without a project it sees no folder (a chat lane without one sees all read-only). */
  external?: boolean;
  /** Tells the host the applied project's name (undefined: none), for a folded summary line. */
  onProject?: (name: string | undefined) => void;
}

/** What the row says about the folders the session may use: "name · 읽기 전용". */
function usedFolders(project: Project, applied: AppliedProject): { id: string; label: string; level: string }[] {
  const labels = folderLabels(project.folders);
  return project.folders.flatMap((f, i) => {
    const level = own(applied.session.rights, f.id) ?? 'off';
    return level === 'off' ? [] : [{ id: f.id, label: labels[i].label, level: levelName(level) }];
  });
}

export function ProjectRow({ laneId, running, connected, keepAs, external = false, onProject }: Props) {
  const [projects, refreshProjects] = useProjects();
  const { applied, apply, clear } = useAppliedProject(laneId, keepAs);
  const [open, setOpen] = useState(false);
  const [statuses, setStatuses] = useState<Record<string, FolderStatus>>({});
  const runningNow = useRef(running);
  runningNow.current = running;
  const project = applied && projects.projects.find((p) => p.id === applied.projectId);
  const used = project && applied ? usedFolders(project, applied) : [];
  const projectName = project?.name;
  useEffect(() => onProject?.(projectName), [onProject, projectName]);

  // Chrome may take a folder's access back while the panel stays open: look again when the panel is looked at.
  const look = useCallback(async () => {
    if (!project) return;
    const handleIds = project.folders.flatMap((f) => (f.handleId ? [f.handleId] : []));
    await refreshProjectFolders(handleIds);
    setStatuses(await folderStatuses(project));
  }, [project]);
  useEffect(() => {
    void look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [look]);

  const allowFolder = async (folderId: string) => {
    const handleId = project?.folders.find((f) => f.id === folderId)?.handleId;
    const stored = handleId ? await loadStoredHandle(handleId) : undefined;
    if (stored) await requestHandlePermission(stored.handle);
    await look();
  };
  const needAllow = used.filter((f) => own(statuses, f.id) === 'needs-allow');

  const summary = project ? t(`${project.name} · 폴더 ${used.length}개`, `${project.name} · ${used.length} folders`) : t('프로젝트 없음', 'No project');
  return (
    <div className="ss-project" data-testid="project-row">
      <button type="button" className="ss-project-main" data-testid="project-row-open" aria-haspopup="dialog" title={t('폴더 권한 보기와 바꾸기', 'See and change folder rights')} onClick={() => { void refreshProjects(); setOpen(true); }}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-text)" strokeWidth="1.7">
          <path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
        </svg>
        <span className="ell" data-testid="project-row-summary">{summary}</span>
        {external && !project && (
          <span className="ss-project-detail ell" data-testid="project-row-none">
            {t('폴더를 볼 수 없음', 'Sees no folder')}
          </span>
        )}
        {used.length > 0 && (
          <span className="ss-project-detail ell" data-testid="project-row-rights">
            {used.map((f) => `${f.label} ${f.level}`).join(', ')}
          </span>
        )}
        <span className="ss-folder-link">{t('폴더 권한', 'Folder rights')}  ›</span>
      </button>
      {needAllow.map((f) => (
        <button key={f.id} type="button" className="ghost small-btn" data-testid="project-row-allow" title={t('Chrome이 이 폴더 접근을 거뒀습니다', 'Chrome took this folder access back')} onClick={() => void allowFolder(f.id)}>
          {t(`${f.label} 다시 허용`, `Allow ${f.label} again`)}
        </button>
      ))}
      {open && (
        <FolderRightsSheet
          laneId={laneId}
          projects={projects}
          connected={connected}
          applied={applied}
          isRunning={() => runningNow.current}
          onApplied={apply}
          onCleared={clear}
          onProjectsChanged={refreshProjects}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
