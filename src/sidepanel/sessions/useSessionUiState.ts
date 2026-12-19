import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_UI_STATE, dropUiState, loadUiState, onUiStateDropped, saveUiState, uiStateKey, type SessionRef, type SessionUiState, type ViewMode } from './ui-state';

/** A change is written at most this long after it happens; changes in between go in the same write. */
const SAVE_DELAY_MS = 250;

interface Loaded {
  key: string;
  value: SessionUiState;
}

interface Pending {
  ref: SessionRef;
  value: SessionUiState;
}

export interface SessionUiStateControls extends SessionUiState {
  /** False until the saved state is back; changes made before that are ignored. */
  ready: boolean;
  setDraft: (draft: string) => void;
  setView: (view: ViewMode) => void;
  /** The session ended: cancels the waiting write and removes the saved entry. Later changes are ignored. */
  discard: () => Promise<void>;
}

/** The draft and view mode of one session, kept across a panel reopen (see ui-state.ts). */
export function useSessionUiState(ref: SessionRef | null): SessionUiStateControls {
  const key = ref ? uiStateKey(ref) : null;
  const [loaded, setLoadedState] = useState<Loaded | null>(null);
  const latest = useRef<Loaded | null>(null);
  const setLoaded = useCallback((next: Loaded) => {
    latest.current = next;
    setLoadedState(next);
  }, []);
  const refNow = useRef(ref);
  refNow.current = ref;
  const pending = useRef<Pending | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ended = useRef(false);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const job = pending.current;
    pending.current = null;
    if (job) saveUiState(job.ref, job.value).catch(() => {});
  }, []);

  useEffect(() => {
    const target = refNow.current;
    if (!key || !target) return;
    let live = true;
    ended.current = false;
    const stopListening = onUiStateDropped((dropped) => {
      if (dropped !== key) return;
      ended.current = true;
      clearTimeout(timer.current);
      timer.current = undefined;
      pending.current = null;
    });
    loadUiState(target).then(
      (value) => live && setLoaded({ key, value }),
      () => live && setLoaded({ key, value: DEFAULT_UI_STATE }),
    );
    window.addEventListener('pagehide', flush);
    return () => {
      live = false;
      latest.current = null;
      window.removeEventListener('pagehide', flush);
      stopListening();
      flush();
    };
  }, [key, flush, setLoaded]);

  const change = useCallback((patch: Partial<SessionUiState>) => {
    const target = refNow.current;
    const current = latest.current;
    if (ended.current || !target || !current || current.key !== uiStateKey(target)) return;
    const value = { ...current.value, ...patch };
    pending.current = { ref: target, value };
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_DELAY_MS);
    setLoaded({ key: current.key, value });
  }, [flush, setLoaded]);

  const discard = useCallback(async () => {
    const target = refNow.current;
    if (target) await dropUiState(target);
  }, []);

  const ready = key != null && loaded?.key === key;
  const value = ready ? loaded.value : DEFAULT_UI_STATE;
  return {
    ...value,
    ready,
    setDraft: useCallback((draft: string) => change({ draft }), [change]),
    setView: useCallback((view: ViewMode) => change({ view }), [change]),
    discard,
  };
}
