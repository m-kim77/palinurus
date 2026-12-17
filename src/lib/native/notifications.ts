/**
 * Closed-panel waiting notifications and click-to-open sidePanel handling.
 *
 * When the side panel is closed and an approval, user-input, or browser_waiting event arrives,
 * a notification alerts the user. Clicking it attempts chrome.sidePanel.open; if Chrome rejects
 * the call (e.g. notification click not accepted as a user gesture), a fallback notification guides
 * the user to click the toolbar icon.
 */
import { t } from '../i18n';

export const WAITING_NOTE_PREFIX = 'palinurus-wait:';
export const OPEN_HINT_NOTE_ID = 'palinurus-open-hint';

export type WaitingKind = 'browser' | 'approval' | 'input';

const BRIDGE_NOTE_PREFIX = 'bridge-';
/** The session screen's own notifications (see sessions/wait-notes.ts): the panel goes to the session, the service worker only opens the panel. */
const LANE_NOTE_PREFIX = 'palinurus-lane:';

export interface NotificationControllerOptions {
  isPanelOpen: () => boolean;
  onPanelRequested?: (windowId: number) => void;
}

export const terminalNotificationKey = (windowId: number) => `terminalNotification:${windowId}`;

function noteIdOf(kind: WaitingKind, id: string): string {
  return `${WAITING_NOTE_PREFIX}${kind}:${id}`;
}

function waitingMessage(kind: WaitingKind, tool?: string): string {
  if (kind === 'browser') {
    return tool
      ? t(`브라우저 작업(${tool})을 이어 가려면 패널을 여세요.`, `Open the side panel to continue browser work (${tool}).`)
      : t('브라우저 작업을 이어 가려면 패널을 여세요.', 'Open the side panel to continue browser work.');
  }
  if (kind === 'approval') {
    return t('승인이 필요합니다. 패널을 열어 확인하세요.', 'Approval needed. Open the side panel to confirm.');
  }
  return t('입력이 필요합니다. 패널을 열어 응답하세요.', 'Input needed. Open the side panel to respond.');
}

export class NotificationController {
  private readonly isPanelOpen: () => boolean;
  private readonly onPanelRequested?: (windowId: number) => void;
  private readonly activeNotes = new Set<string>();
  private lastWindowId: number | null = null;

  constructor(options: NotificationControllerOptions) {
    this.isPanelOpen = options.isPanelOpen;
    this.onPanelRequested = options.onPanelRequested;
  }

  setLastWindowId(windowId: number | null | undefined): void {
    const none = chrome.windows?.WINDOW_ID_NONE ?? -1;
    if (typeof windowId === 'number' && windowId !== none && windowId >= 0) {
      this.lastWindowId = windowId;
    }
  }

  async notifyWaiting(kind: WaitingKind, id: string, opts?: { tool?: string }): Promise<boolean> {
    if (this.isPanelOpen() || !chrome.notifications?.create) return false;
    const noteId = noteIdOf(kind, id);
    this.activeNotes.add(noteId);
    try {
      await chrome.notifications.create(noteId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'Palinurus',
        message: waitingMessage(kind, opts?.tool),
        requireInteraction: true,
      });
      return true;
    } catch {
      this.activeNotes.delete(noteId);
      return false;
    }
  }

  async clearWaiting(kind: WaitingKind, id: string): Promise<void> {
    const noteId = noteIdOf(kind, id);
    this.activeNotes.delete(noteId);
    await chrome.notifications?.clear(noteId).catch(() => {});
  }

  async clearAllWaiting(): Promise<void> {
    const ids = [...this.activeNotes];
    this.activeNotes.clear();
    await Promise.all(ids.map((id) => chrome.notifications?.clear(id).catch(() => {})));
  }

  /**
   * Handles chrome.notifications.onClicked. Calls chrome.sidePanel.open synchronously when
   * lastWindowId is known to maximize user-gesture preservation; falls back to toolbar guidance.
   */
  handleNotificationClick(notificationId: string): Promise<boolean> {
    if (!notificationId.startsWith(WAITING_NOTE_PREFIX) && !notificationId.startsWith(BRIDGE_NOTE_PREFIX) && !notificationId.startsWith(LANE_NOTE_PREFIX)) {
      return Promise.resolve(false);
    }
    this.activeNotes.delete(notificationId);

    // Trigger sidePanel.open synchronously before any await when we already know the windowId.
    let openAttempt: Promise<void>;
    if (this.lastWindowId != null && chrome.sidePanel?.open) {
      try {
        this.onPanelRequested?.(this.lastWindowId);
        openAttempt = Promise.resolve(chrome.sidePanel.open({ windowId: this.lastWindowId }));
      } catch (err) {
        openAttempt = Promise.reject(err);
      }
    } else {
      openAttempt = (async () => {
        if (!chrome.sidePanel?.open) throw new Error('sidePanel.open unavailable');
        const win = await chrome.windows?.getLastFocused?.();
        if (win?.id == null) throw new Error('No browser window available');
        this.setLastWindowId(win.id);
        this.onPanelRequested?.(win.id);
        await chrome.sidePanel.open({ windowId: win.id });
      })();
    }

    return openAttempt.then(
      async () => {
        await chrome.notifications?.clear(notificationId).catch(() => {});
        return true;
      },
      async () => {
        await chrome.notifications?.clear(notificationId).catch(() => {});
        await chrome.notifications
          ?.create(OPEN_HINT_NOTE_ID, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon128.png'),
            title: 'Palinurus',
            message: t('툴바 아이콘을 눌러 패널을 여세요.', 'Click the toolbar icon to open the side panel.'),
          })
          .catch(() => {});
        return false;
      },
    );
  }
}
