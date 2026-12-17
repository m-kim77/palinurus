import type { FolderSource } from '../../../lib/files/store';
import { t } from '../../../lib/i18n';
import { Files } from '../Files';
import { ProjectsSection } from './ProjectsSection';
import { useProjects } from './useProjects';

/** Settings → 프로젝트와 폴더: the project list, then the folders connected the old way. */
export function ProjectsAndFolders({ folders, reload }: { folders: FolderSource[]; reload: () => Promise<void> }) {
  const [state, refresh] = useProjects();
  return (
    <>
      <ProjectsSection state={state} refresh={refresh} />
      <h4 className="proj-subhead">{t('연결된 폴더', 'Connected folders')}</h4>
      <p className="hint small">
        {t(
          '프로젝트 없이 연결해 둔 폴더입니다. 자동으로 프로젝트로 옮기지 않으니, 필요한 폴더만 "프로젝트에 넣기"로 넣으세요.',
          'Folders connected without a project. They are not moved automatically: use "Add to a project" for the ones you want.',
        )}
      </p>
      <Files folders={folders} reload={reload} projects={state.projects} onProjectsChanged={refresh} />
    </>
  );
}
