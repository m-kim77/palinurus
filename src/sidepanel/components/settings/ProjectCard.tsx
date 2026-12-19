import { useState } from 'react';
import { supportsDirectoryPicker } from '../../../lib/files/store';
import { t } from '../../../lib/i18n';
import { addHandleToProject, deleteProjectAndHandles, removeFolderFromProject } from '../../../lib/projects/folders';
import { folderLabels } from '../../../lib/projects/registry';
import { setProjectName } from '../../../lib/projects/store';
import { own } from '../../../lib/projects/validate';
import type { Project, ProjectsState } from '../../../lib/projects/types';
import { NameForm } from './NameForm';
import { ProjectFolderRow } from './ProjectFolderRow';
import { useInlineError } from './useInlineError';

interface Props {
  project: Project;
  state: ProjectsState;
  /** Shows the new state, or reads storage again when called without one. */
  refresh: (next?: ProjectsState) => Promise<void>;
  /** Throws when another project already has this name. */
  checkName: (name: string, projectId: string) => void;
}

type DirectoryPicker = (options: { mode: 'read'; id: string }) => Promise<FileSystemDirectoryHandle>;

export function ProjectCard({ project, state, refresh, checkName }: Props) {
  const [renaming, setRenaming] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, run, setMessage] = useInlineError();
  const labels = folderLabels(project.folders);
  const remembered = own(state.remembered, project.id) ?? {};

  const addFolder = () =>
    run(async () => {
      const handle = await (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker?.({ mode: 'read', id: 'palinurus-project' });
      if (!handle) return;
      const result = await addHandleToProject(project.id, handle);
      if (result.added) await refresh(result.state);
      else setMessage(t('이미 이 프로젝트에 있는 폴더입니다.', 'This folder is already in this project.'));
    });

  const rename = async (name: string) => {
    checkName(name, project.id);
    await refresh(await setProjectName(project.id, name));
    setRenaming(false);
  };

  return (
    <div className="card" data-testid="project-card">
      <div className="card-head">
        {renaming ? (
          <NameForm initial={project.name} submitLabel={t('저장', 'Save')} testId="project-rename" onSubmit={rename} onCancel={() => setRenaming(false)} />
        ) : (
          <>
            <b className="proj-title" data-testid="project-name">
              {project.name}
            </b>
            <button className="ghost small-btn" onClick={() => setRenaming(true)} data-testid="project-rename">
              {t('이름 바꾸기', 'Rename')}
            </button>
            <button className="ghost small-btn" onClick={() => setConfirming(true)} data-testid="project-delete">
              {t('삭제', 'Delete')}
            </button>
          </>
        )}
      </div>
      {confirming && (
        <div className="warn-box" role="alertdialog" data-testid="project-delete-confirm">
          <p>
            {t(
              `"${project.name}" 프로젝트를 삭제할까요? 폴더 등록과 기억한 권한이 지워집니다. 컴퓨터의 폴더와 파일은 그대로입니다.`,
              `Delete the project "${project.name}"? Its folder list and remembered rights are removed. The folders and files on your computer stay.`,
            )}
          </p>
          <div className="row">
            <button
              data-testid="project-delete-yes"
              onClick={() =>
                run(async () => {
                  await refresh(await deleteProjectAndHandles(project));
                })
              }
            >
              {t('삭제', 'Delete')}
            </button>
            <button className="ghost" onClick={() => setConfirming(false)} data-testid="project-delete-no">
              {t('취소', 'Cancel')}
            </button>
          </div>
        </div>
      )}
      {!project.folders.length && <p className="hint small">{t('등록된 폴더가 없습니다.', 'No folders yet.')}</p>}
      <div className="proj-folders">
        {project.folders.map((f, i) => (
          <ProjectFolderRow
            key={f.id}
            folder={f}
            label={labels[i].label}
            remembered={own(remembered, f.id)}
            onRemove={() =>
              run(async () => {
                await refresh(await removeFolderFromProject(project.id, f));
              })
            }
          />
        ))}
      </div>
      {supportsDirectoryPicker() ? (
        <button className="ghost small-btn" onClick={addFolder} data-testid="project-add-folder">
          ＋ {t('폴더 추가', 'Add folder')}
        </button>
      ) : (
        <p className="hint small">{t('이 브라우저에서는 폴더 선택 창을 쓸 수 없습니다.', 'This browser cannot open a folder picker.')}</p>
      )}
      {error && (
        <div className="attach-error" role="alert" data-testid="project-error">
          {error}
        </div>
      )}
    </div>
  );
}
