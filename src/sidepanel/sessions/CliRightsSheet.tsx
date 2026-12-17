/**
 * The folder-rights sheet of a CLI start (session-screen §6.3; cli-sandbox §4.2, §6): pick the project, add folders with
 * the helper's folder dialog (the CLI needs real paths, which Chrome's picker does not give), choose per folder Not used /
 * Read only / Read and write, and whether the CLI may use the internet. Apply only chooses: nothing starts until the user presses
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
import { NameForm } from '../components/settings/NameForm';
import { describeProjectError } from '../components/settings/projectErrors';
import type { PickedFolder } from '../terminal-client';
import { INTERNET_OFF_UNAPPLIABLE } from '../terminal-protection';
import type { AppliedProject } from './applied-project';
import { FolderRightRow } from './FolderRightRow';
import { ProtectionLine } from './ProtectionLine';

interface Props {
  projects: ProjectsState;
  applied?: AppliedProject;
  internet: boolean;
  /** The helper's id of the CLI (agy and OpenCode cannot have the internet turned off as chosen). */
  agent: string;
  agentName: string;
  /** What the helper last said about this CLI's protection, if it has. */
  protection?: ProtectionStatus;
  pickFolder: () => Promise<PickedFolder | null>;
  /** `undefined`: no project (only the CLI's own temporary folder). */
  onApplied: (applied: AppliedProject | undefined, internet: boolean) => void;
  onProjectsChanged: (next?: ProjectsState) => Promise<void>;
  onClose: () => void;
}

/** A folder the dialog returned in this sheet, not yet registered. */
interface Staged extends PickedFolder {
  key: string;
}

type Levels = Readonly<Record<string, FolderRightLevel>>;

export function CliRightsSheet({ projects, applied, internet: internetNow, agent, agentName, protection, pickFolder, onApplied, onProjectsChanged, onClose }: Props) {
  const [projectId, setProjectId] = useState(applied?.projectId ?? '');
  const [levels, setLevels] = useState<Levels>({});
  const [staged, setStaged] = useState<readonly Staged[]>([]);
  const [internet, setInternet] = useState(internetNow);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const project = projects.projects.find((p) => p.id === projectId);
  const statuses: Record<string, FolderStatus> = project ? cliFolderStatuses(project) : {};
  const sameAsApplied = !!project && applied?.projectId === project.id;
  const stagedCount = useRef(0);

  // The levels to start from: this start's own when the project is the one it has, else what the user last applied to the project.
  useEffect(() => {
    setStaged([]);
    setError('');
    if (!project) return setLevels({});
    let live = true;
    void (async () => {
      const start = sameAsApplied ? applied.session.rights : await loadPrefill(project.id, toConnections(cliFolderStatuses(project)), 'session');
      if (live) setLevels(start);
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
      onApplied(undefined, internet);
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
      onApplied({ projectId: latest.id, session }, internet);
      await onProjectsChanged(await loadProjects());
      onClose();
    } catch (e) {
      setError(describeProjectError(e));
    } finally {
      setBusy(false);
    }
  };

  const cannotTurnOff = INTERNET_OFF_UNAPPLIABLE.includes(agent);
  return (
    <div className="ss-sheet-back" data-testid="rights-sheet-back" onClick={onClose}>
      <div className="ss-sheet ss-rights" role="dialog" aria-label={t('폴더 권한', 'Folder rights')} data-testid="cli-rights-sheet" onClick={(e) => e.stopPropagation()}>
        <h4>{t('폴더 권한', 'Folder rights')}</h4>
        {protection ? (
          <ProtectionLine status={protection} cliName={agentName} testId="cli-rights-protection" />
        ) : (
          <p className="hint small" data-testid="cli-rights-protection-note">{t('시작하면 폴더 보호 상태를 확인해 보여 줍니다.', 'Starting checks the folder protection and shows its status.')}</p>
        )}
        <label className="small">
          {t('프로젝트', 'Project')}
          <select value={projectId} data-testid="rights-project" onChange={(e) => setProjectId(e.target.value)}>
            <option value="">{t('프로젝트 없음', 'No project')}</option>
            {projects.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <NameForm submitLabel={t('새 프로젝트', 'New project')} placeholder={t('새 프로젝트 이름', 'New project name')} testId="rights-new-project" onSubmit={makeProject} />
        {!project && <p className="hint small">{t('폴더 없이 시작하면 이 세션만 쓰는 임시 폴더 하나만 쓸 수 있습니다.', 'Without a project the CLI can use only a temporary folder of its own.')}</p>}
        {project && !shown.length && <p className="hint small">{t('등록된 폴더가 없습니다.', 'No folders yet.')}</p>}
        {shown.map((f, i) => (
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
        {project && (
          <button type="button" className="ghost small-btn" data-testid="rights-add-folder" disabled={picking} onClick={() => void add()}>
            ＋ {picking ? t('폴더를 고르는 중…', 'Choosing…') : t('폴더 추가', 'Add folder')}
          </button>
        )}
        <fieldset className="ss-frow" data-testid="rights-internet">
          <legend>{t('인터넷 사용', 'Internet')}</legend>
          <div className="ss-frow-levels" role="radiogroup" aria-label={t('인터넷 사용', 'Internet')}>
            {([false, true] as const).map((on) => (
              <label key={String(on)} className={on === internet ? 'on' : ''}>
                <input type="radio" name="rights-internet" checked={on === internet} data-testid={`rights-internet-${on ? 'on' : 'off'}`} onChange={() => setInternet(on)} />
                {on ? t('켬', 'On') : t('끔', 'Off')}
              </label>
            ))}
          </div>
          <span className="hint small">
            {t('npm install, git push 같은 명령에 필요합니다. 브라우저 조작은 이 설정과 상관없습니다.', 'Needed by commands like npm install and git push. Browser tools do not depend on it.')}
          </span>
          {cannotTurnOff && !internet && (
            <span className="hint small" data-testid="rights-internet-limit">
              {t('이 CLI는 모델 호출 때문에 인터넷을 끌 수 없습니다. 끈 채로 시작하면 확인을 묻습니다.', 'This CLI makes its model calls itself, so the internet cannot be turned off. Starting with it off asks first.')}
            </span>
          )}
        </fieldset>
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
          <button type="button" data-testid="rights-apply" disabled={busy} onClick={() => void apply()}>
            {t('적용', 'Apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
