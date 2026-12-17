import type { SessionFolderRights } from '../../lib/projects/types';

/** The project a chat lane has and the rights the user applied to it (the lane's grant is made from them). */
export interface AppliedProject {
  projectId: string;
  session: SessionFolderRights;
}
