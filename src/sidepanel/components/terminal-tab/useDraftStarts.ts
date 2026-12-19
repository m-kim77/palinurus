import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunningSessionInfo } from '../../../lib/native/protocol';
import type { CliRightsChoice } from '../../sessions/cli-start-rights';
import type { CliDraft } from '../../sessions/useCliScreen';

/** What a new-session tab's start form holds: kept per tab, so tabs never share a choice. */
export interface DraftForm {
  wsId: string;
  agentId: string;
  accountId: string;
  rights: CliRightsChoice;
}

interface Args {
  /** The new-session tab on show, if one is. */
  draft: CliDraft | undefined;
  /** The start form as it is now. */
  form: DraftForm;
  /** Puts a tab's own form back (or a fresh one, on the CLI and account picked in ＋). */
  applyForm: (form: DraftForm) => void;
  sessions: readonly RunningSessionInfo[];
  /** A session started from that tab is running: the tab gives way to the session's own. */
  onDraftStarted?: (id: string) => void;
}

export interface DraftStarts {
  /** The start just sent, from the tab on show (or from a session's own screen). */
  noteStart: (agentId: string) => void;
  /** The tab the latest start came from: a refused start's prompt belongs to it, and to no other tab. */
  startOwner: string | undefined;
  /** The user chose not to start: the tab stays, nothing waits for a session. */
  declined: () => void;
}

interface PendingStart {
  draftId: string;
  agentId: string;
  before: ReadonlySet<string>;
}

/**
 * New-session tabs (＋ → a CLI), each with its own start form and its own start: a tab stays on show while its start waits for
 * the helper (and through a refused start's prompt), and goes only once its session is running.
 */
export function useDraftStarts({ draft, form, applyForm, sessions, onDraftStarted }: Args): DraftStarts {
  const forms = useRef(new Map<string, DraftForm>());
  const formRef = useRef(form);
  formRef.current = form;
  const applyRef = useRef(applyForm);
  applyRef.current = applyForm;
  const shownId = draft?.id;
  const prevId = useRef<string | undefined>(undefined);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // Leaving a tab keeps its form; showing a tab puts its own form back, or a fresh one on the CLI picked in ＋.
  useEffect(() => {
    const prev = prevId.current;
    if (prev === shownId) return;
    if (prev) forms.current.set(prev, formRef.current);
    prevId.current = shownId;
    const shown = draftRef.current;
    if (!shown) return;
    applyRef.current(forms.current.get(shown.id) ?? { wsId: formRef.current.wsId, agentId: shown.cli, accountId: shown.accountId, rights: {} });
  }, [shownId]);

  const [startOwner, setStartOwner] = useState<string | undefined>();
  const pending = useRef<PendingStart | undefined>(undefined);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const noteStart = useCallback((agentId: string) => {
    const id = draftRef.current?.id;
    setStartOwner(id);
    pending.current = id ? { draftId: id, agentId, before: new Set(sessionsRef.current.map((s) => s.session_id)) } : undefined;
  }, []);
  const declined = useCallback(() => {
    pending.current = undefined;
  }, []);

  // The tab's session is running: only then does the tab go.
  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    const born = sessions.some((s) => !p.before.has(s.session_id) && s.agent === p.agentId);
    if (!born) return;
    pending.current = undefined;
    forms.current.delete(p.draftId);
    onDraftStarted?.(p.draftId);
  }, [sessions, onDraftStarted]);

  return { noteStart, startOwner, declined };
}
