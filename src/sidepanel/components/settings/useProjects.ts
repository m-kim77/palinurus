import { useCallback, useEffect, useState } from 'react';
import { loadProjects } from '../../../lib/projects/store';
import { EMPTY_PROJECTS, type ProjectsState } from '../../../lib/projects/types';

export function useProjects(): [ProjectsState, (next?: ProjectsState) => Promise<void>] {
  const [state, setState] = useState<ProjectsState>(EMPTY_PROJECTS);
  /** With a state, shows it; without, reads storage again. */
  const refresh = useCallback(async (next?: ProjectsState) => setState(next ?? (await loadProjects())), []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return [state, refresh];
}
