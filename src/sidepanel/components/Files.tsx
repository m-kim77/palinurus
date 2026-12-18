import { useRef, useState } from 'react';
import {
  addFolderFromFileList,
  addFolderViaPicker,
  formatSize,
  listFiles,
  removeFolder,
  requestFolderPermission,
  supportsDirectoryPicker,
  type FileEntry,
  type FolderSource,
} from '../../lib/files/store';
import { t } from '../../lib/i18n';
import type { Project, ProjectsState } from '../../lib/projects/types';
import { MoveToProject } from './settings/MoveToProject';

/** Set in Settings, where a connected folder can be put into a project. Without it (the chat popover) the list is as before. */
interface ProjectLink {
  projects?: readonly Project[];
  onProjectsChanged?: (next: ProjectsState) => void | Promise<void>;
}

export function Files({ folders, reload, projects, onProjectsChanged }: { folders: FolderSource[]; reload: () => Promise<void> } & ProjectLink) {
  const [err, setErr] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const pick = async () => {
    setErr('');
    try {
      await addFolderViaPicker();
      await reload();
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setErr((e as Error).message);
    }
  };

  return (
    <div className="files">
      <p className="hint">
        {t(
          'AI가 참고할 내 컴퓨터 폴더를 연결하세요. 채팅에서 "폴더이름/파일"처럼 말하면 AI가 목록을 보고 파일을 읽습니다. (읽기 전용, 내용은 선택한 모델로만 전송됩니다)',
          'Connect folders on this computer for the AI to read. Say "folder/file" in the chat and the AI lists and reads the files. (Read-only; contents go only to the model you picked.)',
        )}
      </p>
      <div className="row">
        {supportsDirectoryPicker() && (
          <button onClick={pick} data-testid="folder-pick">
            📁 {t('폴더 연결 (계속 유지)', 'Connect folder (kept)')}
          </button>
        )}
        <button className="ghost" onClick={() => inputRef.current?.click()}>
          {t('폴더 불러오기 (이번만)', 'Load folder (this session only)')}
        </button>
        <input
          ref={inputRef}
          type="file"
          hidden
          multiple
          data-testid="folder-input"
          // @ts-expect-error non-standard attribute
          webkitdirectory=""
          onChange={async (e) => {
            if (e.target.files?.length) {
              addFolderFromFileList(e.target.files);
              await reload();
            }
            e.target.value = '';
          }}
        />
      </div>
      {err && <div className="attach-error">{err}</div>}
      {!folders.length && <p className="empty">{t('연결된 폴더가 없습니다.', 'No folders connected.')}</p>}
      {folders.map((f) => (
        <FolderCard key={f.id} folder={f} folders={folders} reload={reload} projects={projects} onProjectsChanged={onProjectsChanged} />
      ))}
      <p className="hint small">
        {t(
          '브라우저 보안상 확장 프로그램은 폴더의 전체 경로(예: /Users/…)를 알 수 없고, 선택한 폴더만 읽을 수 있습니다. node_modules, .git 등은 자동 제외됩니다. 채팅창에 파일을 끌어다 놓으면 그 파일만 바로 첨부됩니다.',
          "For security the extension cannot see a folder's full path (e.g. /Users/…) and reads only the folder you picked. node_modules, .git and the like are skipped. Drop a file onto the chat to attach just that file.",
        )}
      </p>
    </div>
  );
}

function FolderCard({ folder, folders, reload, projects, onProjectsChanged }: { folder: FolderSource; folders: FolderSource[]; reload: () => Promise<void> } & ProjectLink) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [err, setErr] = useState('');

  const toggle = async () => {
    if (open) return setOpen(false);
    setOpen(true);
    try {
      setEntries(await listFiles(folders, folder.name, true, 200));
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="card" data-testid="folder-card">
      <div className="card-head">
        <button className="folder-name" onClick={toggle}>
          {open ? '▾' : '▸'} 📁 {folder.name}
        </button>
        <span className="tag">{folder.kind === 'handle' ? t('유지됨', 'kept') : t('이번 세션', 'this session')}</span>
        {folder.permission !== 'granted' && (
          <button
            data-testid="folder-allow"
            title={t('크롬이 폴더 접근을 다시 묻습니다. 크롬이 계속 허용하는 선택지를 보여 주면 그것을 고르세요.', 'Chrome asks for folder access again. If Chrome offers to keep allowing it, pick that.')}
            onClick={async () => {
              await requestFolderPermission(folder);
              await reload();
            }}
          >
            {t('허용', 'Allow')}
          </button>
        )}
        <button
          className="ghost"
          onClick={async () => {
            await removeFolder(folder);
            await reload();
          }}
          aria-label={t('연결 해제', 'Disconnect')}
        >
          ×
        </button>
      </div>
      {projects && onProjectsChanged && <MoveToProject folder={folder} projects={projects} onChanged={onProjectsChanged} />}
      {open && (
        <div className="tree">
          {err && <div className="attach-error">{err}</div>}
          {entries?.map((e) => (
            <div key={e.path} className="tree-row" style={{ paddingLeft: (e.path.split('/').length - 2) * 12 }}>
              {e.kind === 'dir' ? '📁' : '📄'} {e.path.split('/').pop()} {e.kind === 'file' && <small>{formatSize(e.size)}</small>}
            </div>
          ))}
          {entries?.length === 200 && <div className="hint small">{t('(200개까지만 표시)', '(first 200 shown)')}</div>}
        </div>
      )}
    </div>
  );
}
