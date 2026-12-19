import { t } from '../../../lib/i18n';
import { createProject } from '../../../lib/projects/store';
import type { ProjectsState } from '../../../lib/projects/types';
import { NameForm } from './NameForm';
import { ProjectCard } from './ProjectCard';

interface Props {
  state: ProjectsState;
  refresh: (next?: ProjectsState) => Promise<void>;
}

export function ProjectsSection({ state, refresh }: Props) {
  const checkName = (name: string, projectId?: string) => {
    const wanted = name.trim().toLowerCase();
    if (wanted && state.projects.some((p) => p.id !== projectId && p.name.toLowerCase() === wanted)) {
      throw new Error(t('같은 이름의 프로젝트가 이미 있습니다.', 'A project with this name already exists.'));
    }
  };

  const create = async (name: string) => {
    checkName(name);
    await refresh((await createProject(name)).state);
  };

  return (
    <div data-testid="projects-section">
      <p className="hint" data-testid="projects-hint">
        {t(
          '프로젝트는 폴더를 묶어 두는 목록입니다. 폴더를 등록해도 AI가 읽을 수 있게 되지는 않습니다. 새 폴더는 세션에서 "사용 안 함"으로 시작하고, 세션을 시작할 때 폴더마다 사용 안 함, 읽기 전용, 읽기 및 쓰기 중에서 고릅니다.',
          'A project is a list of folders. Registering a folder does not let the AI read it. A new folder starts as "Not used" in sessions, and you choose Not used, Read only or Read and write for each folder when a session starts.',
        )}
      </p>
      <NameForm submitLabel={t('프로젝트 만들기', 'Create project')} placeholder={t('프로젝트 이름', 'Project name')} testId="project-create" onSubmit={create} />
      {!state.projects.length && <p className="empty">{t('프로젝트가 없습니다.', 'No projects yet.')}</p>}
      {state.projects.map((p) => (
        <ProjectCard key={p.id} project={p} state={state} refresh={refresh} checkName={checkName} />
      ))}
    </div>
  );
}
