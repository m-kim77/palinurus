/**
 * The folder-rights sheet of a direct chat (session-screen §6.3; workspaces §3.5): pick the lane's
 * project, add folders to it with the browser's folder picker, and choose per folder Not used /
 * Read only / Read and write. The sheet only reads until the user presses Apply: a cancel (or a
 * closed sheet) stores nothing and grants nothing, and a folder just picked is registered only then.
 * While the session runs, rights can only be lowered.
 */
import { useEffect, useRef, useState } from 'react';
import { loadStoredHandle, refreshProjectFolders, requestHandlePermission, supportsDirectoryPicker, type FolderSource } from '../../lib/files/store';
import { setLaneGrant, laneGrant } from '../../lib/files/rights';
import { t } from '../../lib/i18n';
import { addHandleToProject, classifyPicked, folderStatuses, toConnections, type FolderStatus } from '../../lib/projects/folders';
import { folderLabels } from '../../lib/projects/registry';
import { limitWhileRunning } from '../../lib/projects/rights-change';
import { createProject, loadPrefill, loadProjects, startWithRights } from '../../lib/projects/store';
import type { FolderRightLevel, Project, ProjectsState } from '../../lib/projects/types';
import { own } from '../../lib/projects/validate';
import { describeProjectError } from '../components/settings/projectErrors';
import { RightsProjectPicker } from './RightsProjectPicker';
import { FolderRightRow } from './FolderRightRow';
import type { AppliedProject } from './applied-project';

interface Props {
  laneId: string;
  projects: ProjectsState;
  /** The connected folders (the picked folder is compared with them). */
  connected: readonly FolderSource[];
  applied?: AppliedProject;
  /** Read when Apply is pressed, so a run that started while the sheet was open still counts. */
  isRunning: () => boolean;
  onApplied: (applied: AppliedProject) => void;
  /** "프로젝트 없음" was applied over a project: the lane has no project any more. */
  onCleared: () => void;
  /** The projects changed (a project made, a folder registered). */
  onProjectsChanged: (next?: ProjectsState) => Promise<void>;
  onClose: () => void;
}

/** A folder picked in this sheet, not yet registered. */
interface Staged {
  key: string;
  handle: FileSystemDirectoryHandle;
  /** The stored id of the connected folder it is the same as. */
  existingHandleId?: string;
}

type DirectoryPicker = (options: { mode: 'read'; id: string }) => Promise<FileSystemDirectoryHandle>;
type Levels = Readonly<Record<string, FolderRightLevel>>;

export function FolderRightsSheet({ laneId, projects, connected, applied, isRunning, onApplied, onCleared, onProjectsChanged, onClose }: Props) {
  const [projectId, setProjectId] = useState(applied?.projectId ?? '');
  // Wait for this project's saved levels before accepting edits or applying rights.
  const [loadedId, setLoadedId] = useState<string>();
  const [levels, setLevels] = useState<Levels>({});
  const [statuses, setStatuses] = useState<Record<string, FolderStatus>>({});
  const [staged, setStaged] = useState<readonly Staged[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const running = isRunning();
  const project = projects.projects.find((p) => p.id === projectId);
  const loading = !!project && loadedId !== project.id;
  const sameAsApplied = !!project && applied?.projectId === project.id;
  const current: Levels = sameAsApplied ? applied.session.rights : {};

  // What the project's folders are now, and the levels to start from: this session's own when the
  // project is the one it has, else what the user last applied to the project (read only).
  const stagedCount = useRef(0);
  useEffect(() => {
    setLoadedId(undefined);
    setStaged([]);
    setError('');
    if (!project) {
      setLevels({});
      setStatuses({});
      return;
    }
    let live = true;
    void (async () => {
      const found = await folderStatuses(project);
      const start = sameAsApplied ? applied.session.rights : await loadPrefill(project.id, toConnections(found), 'session');
      if (!live) return;
      setStatuses(found);
      setLevels(start);
      setLoadedId(project.id);
    })().catch((e) => live && setError(describeProjectError(e)));
    return () => {
      live = false;
    };
    // The project's folder list changing under an open sheet does not restart it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id]);

  const shownFolders = [
    ...(project?.folders ?? []).map((f) => ({ rowId: f.id, name: f.name, staged: false })),
    ...staged.map((s) => ({ rowId: s.key, name: s.handle.name, staged: true })),
  ];
  const labels = folderLabels(shownFolders.map((f) => ({ id: f.rowId, name: f.name })));

  const pick = async () => {
    setError('');
    if (!project) return;
    try {
      const handle = await (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker?.({ mode: 'read', id: 'palinurus-project' });
      if (!handle) return;
      const where = await classifyPicked(project, handle, staged.map((s) => s.handle), connected);
      if (where.kind === 'in-project' || where.kind === 'already-picked') {
        setError(t('이미 이 프로젝트에 있는 폴더입니다.', 'This folder is already in this project.'));
        return;
      }
      const key = `new-${++stagedCount.current}`;
      setStaged([...staged, { key, handle, existingHandleId: where.kind === 'connected' ? where.handleId : undefined }]);
      setLevels({ ...levels, [key]: 'off' });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) setError(describeProjectError(e));
    }
  };

  const allowAgain = async (folderId: string) => {
    const handleId = project?.folders.find((f) => f.id === folderId)?.handleId;
    if (!project || !handleId) return;
    const stored = await loadStoredHandle(handleId);
    if (stored) await requestHandlePermission(stored.handle);
    setStatuses(await folderStatuses(project));
  };

  const makeProject = async (name: string) => {
    const made = await createProject(name);
    await onProjectsChanged(made.state);
    setProjectId(made.id);
  };

  /** The commit point: picked folders are registered, then the rights are applied and remembered. */
  const apply = async () => {
    if (!project) {
      // No project over an applied one: the lane's grant goes (a running session cannot change project, so this is only when stopped).
      if (!applied || isRunning()) return;
      setLaneGrant(laneId, undefined);
      onCleared();
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      // Request Chrome's grant from the user's Apply gesture, never from a model call.
      const missing = t('Chrome에서 폴더 쓰기를 허용하거나 읽기 전용을 선택하세요.', 'Allow folder writes in Chrome or choose read only.');
      for (const f of project.folders) {
        if (own(levels, f.id) !== 'rw' || !f.handleId) continue;
        const stored = await loadStoredHandle(f.handleId);
        if (!stored || !(await requestHandlePermission(stored.handle, 'readwrite'))) throw new Error(missing);
      }
      for (const s of staged) {
        if (own(levels, s.key) === 'rw' && !(await requestHandlePermission(s.handle, 'readwrite'))) throw new Error(missing);
      }
      let latest: Project = project;
      const chosen: Record<string, FolderRightLevel> = {};
      for (const f of project.folders) chosen[f.id] = own(levels, f.id) ?? 'off';
      for (const s of staged) {
        const before = new Set(latest.folders.map((f) => f.id));
        const result = await addHandleToProject(latest.id, s.handle, s.existingHandleId);
        if (!result.added) continue;
        const next = result.state.projects.find((p) => p.id === latest.id);
        const added = next?.folders.find((f) => !before.has(f.id));
        if (!next || !added) continue;
        latest = next;
        chosen[added.id] = own(levels, s.key) ?? 'off';
      }
      const limited = limitWhileRunning(sameAsApplied ? applied.session.rights : {}, chosen, isRunning());
      const found = await folderStatuses(latest);
      const session = await startWithRights({
        projectId: latest.id,
        target: 'session',
        chosen: limited.rights,
        connections: toConnections(found),
        prev: applied?.session,
        start: async (next) => {
          // The folders only this project has are resolved first, so the lane's next tool call finds them.
          await refreshProjectFolders(latest.folders.flatMap((f) => (f.handleId ? [f.handleId] : [])));
          setLaneGrant(laneId, laneGrant(latest, next));
        },
      });
      onApplied({ projectId: latest.id, session });
      await onProjectsChanged(await loadProjects());
      onClose();
    } catch (e) {
      setError(describeProjectError(e));
    } finally {
      setBusy(false);
    }
  };

  const locked = running && !!applied;
  return (
    <div className="ss-sheet-back" data-testid="rights-sheet-back" onClick={onClose}>
      <div className="ss-sheet ss-rights" role="dialog" aria-label={t('폴더 권한', 'Folder rights')} data-testid="rights-sheet" onClick={(e) => e.stopPropagation()}>
        <header className="ss-rights-head">
          <h4>{t('작업 폴더', 'Working folders')}</h4>
          <button type="button" aria-label={t('닫기', 'Close')} onClick={onClose}>×</button>
        </header>
        <RightsProjectPicker projects={projects} value={projectId} locked={running} onSelect={setProjectId} onCreate={makeProject} />
        {running && (
          <p className="hint small" data-testid="rights-running-note">
            {locked ? t('실행 중에는 권한을 줄이기만 할 수 있습니다. 늘리려면 먼저 멈추세요.', 'While it runs you can only lower rights. Stop it first to raise them.') : t('실행 중에는 프로젝트를 고를 수 없습니다. 먼저 멈추세요.', 'You cannot pick a project while it runs. Stop it first.')}
          </p>
        )}
        {loading && !error && <p role="status" className="hint small">{t('폴더 권한 확인 중…', 'Checking folder access…')}</p>}
        {project && !loading && (
          <div className="ss-folder-head">
            <b>{t('이 세션의 폴더 권한', 'Session folder access')}</b>
            {!running && supportsDirectoryPicker() && (
              <button type="button" className="ghost small-btn" data-testid="rights-add-folder" onClick={() => void pick()}>
                ＋ {t('폴더 추가', 'Add folder')}
              </button>
            )}
          </div>
        )}
        {project && !loading && !shownFolders.length && <p className="hint small">{t('등록된 폴더가 없습니다.', 'No folders yet.')}</p>}
        {!loading && shownFolders.map((f, i) => (
          <FolderRightRow
            key={f.rowId}
            rowId={f.rowId}
            label={labels[i].label}
            level={own(levels, f.rowId) ?? 'off'}
            current={own(current, f.rowId) ?? 'off'}
            running={running}
            status={f.staged ? 'ok' : (own(statuses, f.rowId) ?? 'ok')}
            onChange={(level) => setLevels({ ...levels, [f.rowId]: level })}
            onAllow={() => void allowAgain(f.rowId)}
          />
        ))}
        <p className="hint small">{t('저장은 선택한 폴더 바로 아래에만 가능합니다. 하위 폴더는 따로 추가하세요. 외부 업로드는 별도 승인이 필요합니다.', 'Save directly in selected folders. Add subfolders separately. Uploads require approval.')}</p>
        {error && (
          <div className="attach-error" role="alert" data-testid="rights-error">
            {error}
          </div>
        )}
        <div className="row">
          <button type="button" className="ghost" data-testid="rights-cancel" onClick={onClose}>
            {t('취소', 'Cancel')}
          </button>
          <button type="button" data-testid="rights-apply" disabled={loading || busy || (!project && !applied)} onClick={() => void apply()}>
            {t('적용', 'Apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
