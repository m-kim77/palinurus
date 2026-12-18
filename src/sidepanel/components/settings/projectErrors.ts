import { t } from '../../../lib/i18n';
import { MAX_FOLDER_NAME, MAX_PROJECT_NAME, MAX_PROJECTS } from '../../../lib/projects/types';
import { MAX_RIGHTS_FOLDERS } from '../../../lib/native/protocol';

/** The model throws English messages meant for logs; this turns the ones a user can cause into a sentence for the screen. */
export function describeProjectError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (message.startsWith('Project name')) {
    return t(`프로젝트 이름은 ${MAX_PROJECT_NAME}자까지, 비워 두거나 줄바꿈 같은 제어 문자를 넣을 수 없습니다.`, `A project name is 1–${MAX_PROJECT_NAME} characters with no control characters.`);
  }
  if (message.startsWith('Folder name')) {
    return t(`폴더 이름은 ${MAX_FOLDER_NAME}자까지, 비워 두거나 제어 문자를 넣을 수 없습니다.`, `A folder name is 1–${MAX_FOLDER_NAME} characters with no control characters.`);
  }
  if (message.startsWith('At most') && message.endsWith('projects')) {
    return t(`프로젝트는 ${MAX_PROJECTS}개까지 만들 수 있습니다.`, `You can have at most ${MAX_PROJECTS} projects.`);
  }
  if (message.includes('folders per project')) {
    return t(`한 프로젝트에는 폴더를 ${MAX_RIGHTS_FOLDERS}개까지 넣을 수 있습니다.`, `A project holds at most ${MAX_RIGHTS_FOLDERS} folders.`);
  }
  if (message === 'Unknown project') return t('프로젝트를 찾을 수 없습니다. 목록을 새로 고쳤습니다.', 'That project no longer exists. The list was refreshed.');
  return message;
}
