import type { SessionFolderRights } from '../../lib/projects/types';

/** The project a chat lane has and the rights the user applied to it (the lane's grant is made from them). */
export interface AppliedProject {
  projectId: string;
  session: SessionFolderRights;
}

/**
 * The choice with these folders set back to 'off'. A folder the user picked again is not the folder the old level was
 * chosen for (cli-sandbox §3), so the sheet starts it at 'off' and the user chooses again.
 */
export function withoutFolderRights(applied: AppliedProject, folderIds: ReadonlySet<string>): AppliedProject {
  if (folderIds.size === 0) return applied;
  const rights = { ...applied.session.rights };
  for (const id of folderIds) rights[id] = 'off';
  return { ...applied, session: { ...applied.session, rights, version: applied.session.version + 1 } };
}
