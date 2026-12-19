/**
 * The folder-rights sheet of a CLI start (session-screen §6.3; cli-sandbox §4.2, §6): pick the project, add folders with
 * the helper's folder dialog (the CLI needs real paths, which Chrome's picker does not give), choose per folder Not used /
 * Read only / Read and write. Apply only chooses: nothing starts until the user presses
 * Start, a cancel stores nothing, and the choice is remembered for the project only once the CLI has started. The protection status is shown at the top once the helper has reported one.
 */
import { useEffect, useRef, useState } from 'react';
import { t } from '../../lib/i18n';
import type { ProtectionStatus } from '../../lib/native/protocol';
import { cliFolderStatuses, toConnections, type FolderStatus } from '../../lib/projects/folders';
import { folderLabels } from '../../lib/projects/registry';
import { createProject, loadPrefill, loadProjects, prepareSessionRights, registerFolder } from '../../lib/projects/store';
import type { FolderRightLevel, Project, ProjectsState } from '../../lib/projects/types';
import { own } from '../../lib/projects/validate';
import { RightsProjectPicker } from './RightsProjectPicker';
import { describeProjectError } from '../components/settings/projectErrors';
import type { PickedFolder } from '../terminal-client';
import type { AppliedProject } from './applied-project';
import { FolderRightRow } from './FolderRightRow';
import { ProtectionLine } from './ProtectionLine';

interface Props {
  projects: ProjectsState;
  applied?: AppliedProject;
  agentName: string;
  /** What the helper last said about this CLI's protection, if it has. */
  protection?: ProtectionStatus;
  pickFolder: () => Promise<PickedFolder | null>;
  /** `undefined`: no project (only the CLI's own temporary folder). */
  onApplied: (applied: AppliedProject | undefined) => void;
  onProjectsChanged: (next?: ProjectsState) => Promise<void>;
  onClose: () => void;
}

/** A folder the dialog returned in this sheet, not yet registered. */
interface Staged extends PickedFolder {
  key: string;
}

type Levels = Readonly<Record<string, FolderRightLevel>>;

export function CliRightsSheet({ projects, applied, agentName, protection, pickFolder, onApplied, onProjectsChanged, onClose }: Props) {
  const [projectId, setProjectId] = useState(applied?.projectId ?? '');
  // Wait for this project's saved levels before accepting edits or applying rights.
  const [loadedId, setLoadedId] = useState<string>();
  const [levels, setLevels] = useState<Levels>({});
  const [staged, setStaged] = useState<readonly Staged[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const project = projects.projects.find((p) => p.id === projectId);
  const statuses: Record<string, FolderStatus> = project ? cliFolderStatuses(project) : {};
  const loading = !!project && loadedId !== project.id;
  const sameAsApplied = !!project && applied?.projectId === project.id;
  const stagedCount = useRef(0);

  // The levels to start from: this start's own when the project is the one it has, else what the user last applied to the project.
  useEffect(() => {
    setLoadedId(undefined);
    setStaged([]);
    setError('');
    if (!project) return setLevels({});
    let live = true;
    void (async () => {
      const start = sameAsApplied ? applied.session.rights : await loadPrefill(project.id, toConnections(cliFolderStatuses(project)), 'session');
      if (!live) return;
      setLevels(start);
      setLoadedId(project.id);
    })().catch((e) => live && setError(describeProjectError(e)));
    return () => {
      live = false;
    };
    // The project's folder list changing under an open sheet does not restart it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id]);

  const shown = [
    ...(project?.folders ?? []).map((f) => ({ rowId: f.id, name: f.name, path: f.path, staged: false })),
    ...staged.map((s) => ({ rowId: s.key, name: s.name, path: s.path, staged: true })),
  ];
  const labels = folderLabels(shown.map((f) => ({ id: f.rowId, name: f.name })));

  const add = async () => {
    setError('');
    setPicking(true);
    try {
      const picked = await pickFolder();
      if (!picked) return;
      if (shown.some((f) => f.path === picked.path)) {
        setError(t('이미 이 프로젝트에 있는 폴더입니다.', 'This folder is already in this project.'));
        return;
      }
      const key = `new-${++stagedCount.current}`;
      setStaged((now) => [...now, { ...picked, key }]);
      setLevels((now) => ({ ...now, [key]: 'off' }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  };

  const makeProject = async (name: string) => {
    const made = await createProject(name);
    await onProjectsChanged(made.state);
    setProjectId(made.id);
  };

  /** The commit point: picked folders are registered, then the choice is remembered for the project's next session. */
  const apply = async () => {
    if (!project) {
      onApplied(undefined);
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      let latest: Project = project;
      const chosen: Record<string, FolderRightLevel> = {};
      for (const f of project.folders) chosen[f.id] = own(levels, f.id) ?? 'off';
      for (const s of staged) {
        const before = new Set(latest.folders.map((f) => f.id));
        const result = await registerFolder(latest.id, { name: s.name, path: s.path });
        const next = result.state.projects.find((p) => p.id === latest.id);
        if (!next) continue;
        latest = next;
        if (next.folders.some((f) => f.id === result.id) && !before.has(result.id)) chosen[result.id] = own(levels, s.key) ?? 'off';
      }
      // The sheet only chooses: nothing is remembered for the project until the CLI has started with these rights.
      const session = await prepareSessionRights({ projectId: latest.id, chosen, connections: toConnections(cliFolderStatuses(latest)), prev: applied?.session });
      onApplied({ projectId: latest.id, session });
      await onProjectsChanged(await loadProjects());
      onClose();
    } catch (e) {
      setError(describeProjectError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ss-sheet-back" data-testid="rights-sheet-back" onClick={onClose}>
      <div className="ss-sheet ss-rights" role="dialog" aria-label={t('폴더 권한', 'Folder rights')} data-testid="cli-rights-sheet" onClick={(e) => e.stopPropagation()}>
        <header className="ss-rights-head">
          <h4>{agentName} · {t('작업 폴더', 'Working folders')}</h4>
          <button type="button" aria-label={t('닫기', 'Close')} onClick={onClose}>×</button>
        </header>
        {protection ? (
          <ProtectionLine status={protection} cliName={agentName} testId="cli-rights-protection" />
        ) : (
          <p className="hint small" data-testid="cli-rights-protection-note">{t('시작하면 폴더 보호 상태를 확인해 보여 줍니다.', 'Starting checks the folder protection and shows its status.')}</p>
        )}
        <RightsProjectPicker projects={projects} value={projectId} onSelect={setProjectId} onCreate={makeProject} />
        {!project && <p className="hint small">{t('폴더 없이 시작하면 이 세션만 쓰는 임시 폴더 하나만 쓸 수 있습니다.', 'Without a project the CLI can use only a temporary folder of its own.')}</p>}
        {loading && !error && <p role="status" className="hint small">{t('폴더 권한 확인 중…', 'Checking folder access…')}</p>}
        {project && !loading && (
          <div className="ss-folder-head">
            <b>{t('이 세션의 폴더 권한', 'Session folder access')}</b>
            <button type="button" className="ghost small-btn" data-testid="rights-add-folder" disabled={picking} onClick={() => void add()}>
              ＋ {picking ? t('폴더를 고르는 중…', 'Choosing…') : t('폴더 추가', 'Add folder')}
            </button>
          </div>
        )}
        {project && !loading && !shown.length && <p className="hint small">{t('등록된 폴더가 없습니다.', 'No folders yet.')}</p>}
        {!loading && shown.map((f, i) => (
          <FolderRightRow
            key={f.rowId}
            rowId={f.rowId}
            label={labels[i].label}
            level={own(levels, f.rowId) ?? 'off'}
            current="rw"
            running={false}
            status={f.staged || f.path ? 'ok' : (own(statuses, f.rowId) ?? 'chat-only')}
            onChange={(level) => setLevels({ ...levels, [f.rowId]: level })}
            onAllow={() => {}}
          />
        ))}
        <p className="hint small">{t('파일 삭제와 외부 업로드는 읽기 및 쓰기여도 따로 허락을 받습니다.', 'Deleting files and uploading them to a site still ask you, even with read and write.')}</p>
        {error && (
          <div className="attach-error" role="alert" data-testid="rights-error">
            {error}
          </div>
        )}
        <div className="row">
          <button type="button" className="ghost" data-testid="rights-cancel" onClick={onClose}>
            {t('취소', 'Cancel')}
          </button>
          <button type="button" data-testid="rights-apply" disabled={loading || busy} onClick={() => void apply()}>
            {t('적용', 'Apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
