import { useEffect, useState, type MutableRefObject } from 'react';
import { repickFolderPath } from '../../../lib/projects/store';
import type { ProjectsState } from '../../../lib/projects/types';
import { staleFolders, type StaleFolder } from '../../sessions/stale-folders';
import type { StartedRights } from '../../sessions/session-starts';
import type { SessionAccounts } from '../../sessions/session-accounts';
import type { ProtectionPrompt } from '../../terminal-protection';
import type { TerminalController } from '../../terminal';

/** The last start sent, to note again when the user confirms a refused one. */
export interface LastStart {
  accountId: string;
  agentId: string;
  resume: boolean;
  started?: StartedRights;
}

interface Args {
  terminal: TerminalController;
  /** The refused start's prompt, when the session screen shows it. */
  prompt: ProtectionPrompt | undefined;
  lastStartRef: MutableRefObject<LastStart | null>;
  projects: ProjectsState;
  refreshProjects: (next?: ProjectsState) => Promise<void>;
  sessionAccounts: SessionAccounts;
  expectStarted: (agentId: string, started: StartedRights) => void;
  /** The user is done picking: these folders are new paths, so the rights sheet opens for them to choose a level again. */
  onRepicked: (folderIds: ReadonlySet<string>) => void;
  /** The user chose not to start: the start form opens again. */
  onDecline: () => void;
}

export interface ProtectionFlow {
  staleNow: readonly StaleFolder[];
  staleLeft: readonly StaleFolder[];
  repicked: ReadonlySet<string>;
  repickError: string | undefined;
  repickFolder: (folderId: string) => Promise<void>;
  startAgain: () => void;
  confirmProtection: () => void;
  declineProtection: () => void;
}

/**
 * A refused start (the helper's, or the panel's own check before it) that lists a folder moved or deleted since it was picked
 * (the stored path is stale): the user picks it again in the helper's dialog, and only the helper's canonical answer is stored.
 */
export function useProtectionFlow({ terminal, prompt, lastStartRef, projects, refreshProjects, sessionAccounts, expectStarted, onRepicked, onDecline }: Args): ProtectionFlow {
  /** Folders the user picked again after a refused start named them as gone; and why a pick did not work. */
  const [repicked, setRepicked] = useState<ReadonlySet<string>>(new Set());
  const [repickError, setRepickError] = useState<string | undefined>();
  // The picks of a refused start are forgotten with the refusal.
  const protectionOpen = !!terminal.protectionPrompt;
  useEffect(() => {
    if (!protectionOpen) {
      setRepicked(new Set());
      setRepickError(undefined);
    }
  }, [protectionOpen]);
  const promptApplied = lastStartRef.current?.started?.applied;
  const promptProject = promptApplied && projects.projects.find((p) => p.id === promptApplied.projectId);
  const staleNow = prompt && promptProject ? staleFolders(promptProject.folders, prompt.status.reasons, prompt.stalePaths, repicked) : [];
  const staleLeft = staleNow.filter((f) => !repicked.has(f.id));

  const repickFolder = async (folderId: string) => {
    if (!promptProject) return;
    setRepickError(undefined);
    try {
      const picked = await terminal.pickFolder('project');
      if (!picked) return;
      await refreshProjects(await repickFolderPath(promptProject.id, folderId, picked.path));
      setRepicked((now) => new Set([...now, folderId]));
    } catch (e) {
      setRepickError(e instanceof Error ? e.message : String(e));
    }
  };
  /** The folders are picked again: the refused start is dropped, and the user chooses the level of each new path before starting again. */
  const startAgain = () => {
    const picked = repicked;
    terminal.dismissProtection();
    onRepicked(picked);
  };
  /** The user answered a refused start: it goes out again with that one confirmation, which is not kept anywhere. */
  const confirmProtection = () => {
    const last = lastStartRef.current;
    if (last) {
      sessionAccounts.expectStart(last.accountId, last.agentId);
      if (last.started) expectStarted(last.agentId, last.started);
    }
    terminal.confirmProtection();
  };
  const declineProtection = () => {
    terminal.dismissProtection();
    onDecline();
  };

  return { staleNow, staleLeft, repicked, repickError, repickFolder, startAgain, confirmProtection, declineProtection };
}
