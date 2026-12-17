import { useCallback, useEffect, useState } from 'react';
import { laneGrant, laneGrantOf, loadingGrant, setLaneGrant } from '../../lib/files/rights';
import { loadProjects } from '../../lib/projects/store';
import type { AppliedProject } from './applied-project';
import { appliedFromGrant, dropLaneRights, restoreLaneRights, saveLaneRights } from './lane-rights-state';
import type { SessionRef } from './ui-state';

export interface AppliedProjectControls {
  applied: AppliedProject | undefined;
  /** The user applied rights in the sheet: shown now, and kept for a panel reload when the lane has a saved identity. */
  apply: (next: AppliedProject) => void;
  /** The user took the project away ("프로젝트 없음"): the lane's grant and the saved entry are dropped, so it has what a lane without a project has. */
  clear: () => void;
}

/**
 * The project and rights a lane has, and the way they come back after a panel reload.
 * - `keepAs` undefined: nothing is kept (an external MCP session: its lane ends with the panel).
 * - `keepAs` a chat view: its rights are saved when applied. On load the lane is first marked
 *   "loading", which the file tools see as no folder, and the saved rights are granted again only
 *   after the project's handles are resolved. Nothing saved: the marker is cleared and the lane has
 *   what a lane without a project has. `null`: the view's identity is not known yet; the lane stays marked.
 * A lane that already has a grant (the screen was closed and opened again) shows it as it is.
 */
export function useAppliedProject(laneId: string, keepAs: SessionRef | null | undefined): AppliedProjectControls {
  const [applied, setApplied] = useState<AppliedProject | undefined>();
  const keeps = keepAs !== undefined;
  const refKey = keepAs ? JSON.stringify(keepAs) : '';

  useEffect(() => {
    const existing = laneGrantOf(laneId);
    let live = true;
    // Rights already in force (this screen is shown again): read them back from the grant itself.
    if (existing && !existing.loading) {
      void loadProjects().then(
        (state) => {
          const project = state.projects.find((p) => p.id === existing.projectId);
          if (live && project) setApplied(appliedFromGrant(project, existing));
        },
        (e) => console.warn('[palinurus] the lane rights could not be shown:', e instanceof Error ? e.name : typeof e),
      );
      return () => {
        live = false;
      };
    }
    if (!keeps) return;
    const marker = loadingGrant();
    setLaneGrant(laneId, marker);
    if (!keepAs) return;
    // Only the marker this effect set is replaced: a grant the user applied meanwhile stays.
    const stillMine = () => live && laneGrantOf(laneId) === marker;
    restoreLaneRights(keepAs).then(
      (restored) => {
        if (!stillMine()) return;
        if (!restored) return setLaneGrant(laneId, undefined);
        setLaneGrant(laneId, laneGrant(restored.project, restored.applied.session));
        setApplied(restored.applied);
      },
      // Fail closed: the lane keeps seeing no folder until the user applies rights again.
      (e) => console.warn('[palinurus] the saved folder rights could not be read:', e instanceof Error ? e.name : typeof e),
    );
    return () => {
      live = false;
    };
    // keepAs is compared by its value (refKey), not by identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneId, keeps, refKey]);

  const apply = useCallback(
    (next: AppliedProject) => {
      setApplied(next);
      if (!keepAs) return;
      saveLaneRights(keepAs, next).catch((e) => console.warn('[palinurus] the folder rights could not be kept for a reload:', e instanceof Error ? e.name : typeof e));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refKey],
  );
  const clear = useCallback(
    () => {
      setApplied(undefined);
      setLaneGrant(laneId, undefined);
      if (!keepAs) return;
      dropLaneRights(keepAs).catch((e) => console.warn('[palinurus] the saved folder rights could not be dropped:', e instanceof Error ? e.name : typeof e));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [laneId, refKey],
  );
  return { applied, apply, clear };
}
