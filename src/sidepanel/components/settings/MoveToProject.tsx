import { useState } from 'react';
import { t } from '../../../lib/i18n';
import type { FolderSource } from '../../../lib/files/store';
import { addHandleToProject } from '../../../lib/projects/folders';
import type { Project, ProjectsState } from '../../../lib/projects/types';
import { useInlineError } from './useInlineError';

interface Props {
  folder: FolderSource;
  projects: readonly Project[];
  onChanged: (next: ProjectsState) => void;
}

/** "프로젝트에 넣기" for a folder connected the old way. The folder stays connected; the project gets its own entry, which starts as "Not used". */
export function MoveToProject({ folder, projects, onChanged }: Props) {
  const [error, run, setMessage] = useInlineError();
  const [note, setNote] = useState('');

  if (folder.kind !== 'handle' || !folder.handle) return null;
  const handle = folder.handle;

  const put = (projectId: string) =>
    run(async () => {
      setNote('');
      const project = projects.find((p) => p.id === projectId);
      if (!project) return;
      const result = await addHandleToProject(projectId, handle, folder.id);
      if (!result.added) return setMessage(t(`이미 "${project.name}" 프로젝트에 있는 폴더입니다.`, `This folder is already in "${project.name}".`));
      onChanged(result.state);
      setNote(t(`"${project.name}"에 넣었습니다. 세션에서는 "사용 안 함"으로 시작합니다.`, `Added to "${project.name}". It starts as "Not used" in sessions.`));
    });

  return (
    <div className="proj-move">
      <select
        value=""
        disabled={!projects.length}
        aria-label={t('프로젝트에 넣기', 'Add to a project')}
        data-testid="folder-to-project"
        title={projects.length ? undefined : t('먼저 프로젝트를 만드세요.', 'Create a project first.')}
        onChange={(e) => e.target.value && put(e.target.value)}
      >
        <option value="">{t('프로젝트에 넣기…', 'Add to a project…')}</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      {note && (
        <div className="hint small" data-testid="folder-to-project-note">
          {note}
        </div>
      )}
      {error && (
        <div className="attach-error" role="alert" data-testid="folder-to-project-error">
          {error}
        </div>
      )}
    </div>
  );
}
