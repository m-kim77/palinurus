import { useEffect, useRef, useState } from 'react';
import { chatKey, currentSurface, dropClosedChats, FIRST_VIEW, type ChatSurface } from '../../lib/chat-session';
import { t } from '../../lib/i18n';
import { loadChat, onChatDropped, restoreChat, storeChat, type ChatSnapshot, type RestoredChat } from './chatStore';

/** A change is written at most this long after it happens; changes in between go in the same write. */
const SAVE_DELAY_MS = 250;

export interface SavedChatOptions {
  /** The chat as it is now; read when saving. */
  snapshot: () => ChatSnapshot;
  /** Puts the panel's saved chat back when it opens. */
  restore: (chat: RestoredChat) => void;
  /** The chat cannot be kept (too big, or the storage failed); reason is for the user. */
  onUnsaved: (reason: string) => void;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Keeps this panel's chat in conversation tab `view` across closing and reopening it (see
 * chatStore.ts). `changes` are the values whose change means the chat changed. Returns false until
 * the saved chat, if any, is back; nothing may be sent before then, since a request goes on from
 * the restored chat. The view is fixed for the hook's lifetime.
 */
export function useSavedChat(options: SavedChatOptions, changes: readonly unknown[], view: string = FIRST_VIEW): boolean {
  const viewId = useRef(view).current;
  const latest = useRef(options);
  latest.current = options;
  const surface = useRef<ChatSurface | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [ready, setReady] = useState(false);

  const save = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (!surface.current) return;
    storeChat(surface.current, latest.current.snapshot(), viewId).then(
      (result) => {
        if (result === 'too-big') latest.current.onUnsaved(t('너무 깁니다', 'it is too long'));
      },
      (e: unknown) => latest.current.onUnsaved(errorText(e)),
    );
  };

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const here = await currentSurface();
        await dropClosedChats();
        const saved = await loadChat(here, viewId);
        if (!live) return;
        surface.current = here;
        if (saved) latest.current.restore(restoreChat(saved));
      } catch (e) {
        if (live) latest.current.onUnsaved(errorText(e));
      } finally {
        if (live) setReady(true);
      }
    })();
    // Closing the panel ends the page at once: write a change still waiting for its timer.
    const flush = () => {
      if (timer.current !== undefined) save();
    };
    addEventListener('pagehide', flush);
    // The view was closed by the user: what waits is not written back (dropChat runs before the unmount).
    const stopListening = onChatDropped((key) => {
      if (surface.current && key === chatKey(surface.current, viewId)) {
        clearTimeout(timer.current);
        timer.current = undefined;
      }
    });
    return () => {
      live = false;
      removeEventListener('pagehide', flush);
      stopListening();
      // The view went away without being dropped (the screen was switched off): its last changes are kept.
      flush();
    };
  }, []);

  // Throttled, not debounced: a run's steady stream of events must not keep putting the write off.
  useEffect(() => {
    if (surface.current && timer.current === undefined) timer.current = setTimeout(save, SAVE_DELAY_MS);
  }, changes);

  return ready;
}
