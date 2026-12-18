// The rights a CLI start carries, made from the project and levels the user applied in the start form (session-screen §6.3).
import { laneGrant, type LaneGrant } from '../../lib/files/rights';
import type { ProjectsState } from '../../lib/projects/types';
import { buildSessionRights } from '../terminal-protection';
import type { AppliedProject } from './applied-project';
import type { StartedRights } from './session-starts';

/** What the start form has chosen: the project and its levels (none: no project), and the internet choice (undefined: the mode's default). */
export interface CliRightsChoice {
  applied?: AppliedProject;
  internet?: boolean;
}

const NO_FOLDERS_GRANT: LaneGrant = { projectId: '', version: 0, folders: [] };

/**
 * The rights to send and the grant of the panel's own file tools for this start. A project that is gone counts as no project.
 * Without a project the session still gets rights (no folders), so it is protected with its own temporary folder only, and an
 * explicit empty grant: its lane sees no connected folder (workspaces §3.5).
 */
export function startedRightsFor(state: ProjectsState, applied: AppliedProject | undefined, internet: boolean): StartedRights {
  const project = applied && state.projects.find((p) => p.id === applied.projectId);
  if (!project || !applied) return { rights: buildSessionRights(undefined, {}, internet), grant: NO_FOLDERS_GRANT };
  return {
    projectName: project.name,
    rights: buildSessionRights(project, applied.session.rights, internet),
    grant: laneGrant(project, applied.session),
    applied,
  };
}
