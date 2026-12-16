import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLang } from '../../src/lib/i18n';

const created = new Map<string, chrome.notifications.NotificationOptions>();
const cleared: string[] = [];
const createNotification = vi.fn(async (id: string, opts: chrome.notifications.NotificationOptions) => {
  created.set(id, opts);
  return id;
});
const clearNotification = vi.fn(async (id: string) => {
  created.delete(id);
  cleared.push(id);
  return true;
});
const sidePanelOpen = vi.fn(async (_opts: { windowId?: number; tabId?: number }) => {});
const getLastFocused = vi.fn(async () => ({ id: 42 }));

vi.stubGlobal('chrome', {
  runtime: {
    getURL: (p: string) => `chrome-extension://ext/${p}`,
  },
  notifications: {
    create: createNotification,
    clear: clearNotification,
  },
  sidePanel: {
    open: sidePanelOpen,
  },
  windows: {
    WINDOW_ID_NONE: -1,
    getLastFocused,
  },
});

const { NotificationController, OPEN_HINT_NOTE_ID, WAITING_NOTE_PREFIX } = await import(
  '../../src/lib/native/notifications'
);

describe('NotificationController', () => {
  beforeEach(() => {
    setLang('ko');
    created.clear();
    cleared.length = 0;
    createNotification.mockClear();
    clearNotification.mockClear();
    sidePanelOpen.mockReset();
    sidePanelOpen.mockResolvedValue(undefined);
    getLastFocused.mockReset();
    getLastFocused.mockResolvedValue({ id: 42 });
  });

  it('does not notify when the side panel is open', async () => {
    const ctrl = new NotificationController({ isPanelOpen: () => true });
    await expect(ctrl.notifyWaiting('browser', 'r1', { tool: 'get_page' })).resolves.toBe(false);
    await expect(ctrl.notifyWaiting('approval', 'a1')).resolves.toBe(false);
    await expect(ctrl.notifyWaiting('input', 'i1')).resolves.toBe(false);
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('creates notifications for browser_waiting, approval, and input while the panel is closed', async () => {
    const ctrl = new NotificationController({ isPanelOpen: () => false });

    await expect(ctrl.notifyWaiting('browser', 'r1', { tool: 'get_page' })).resolves.toBe(true);
    await expect(ctrl.notifyWaiting('approval', 'a1')).resolves.toBe(true);
    await expect(ctrl.notifyWaiting('input', 'i1')).resolves.toBe(true);

    expect(created.get(`${WAITING_NOTE_PREFIX}browser:r1`)?.message).toContain('패널을 여세요');
    expect(created.get(`${WAITING_NOTE_PREFIX}approval:a1`)?.message).toContain('승인');
    expect(created.get(`${WAITING_NOTE_PREFIX}input:i1`)?.message).toContain('입력');

    await ctrl.clearWaiting('browser', 'r1');
    expect(created.has(`${WAITING_NOTE_PREFIX}browser:r1`)).toBe(false);

    await ctrl.clearAllWaiting();
    expect(created.size).toBe(0);
  });

  it('attempts chrome.sidePanel.open synchronously on click when lastWindowId is known', async () => {
    const onPanelRequested = vi.fn();
    const ctrl = new NotificationController({ isPanelOpen: () => false, onPanelRequested });
    ctrl.setLastWindowId(7);
    await ctrl.notifyWaiting('browser', 'r1');

    // Call sidePanel.open synchronously (before awaiting) to preserve user gesture
    const pending = ctrl.handleNotificationClick(`${WAITING_NOTE_PREFIX}browser:r1`);
    expect(onPanelRequested).toHaveBeenCalledWith(7);
    expect(sidePanelOpen).toHaveBeenCalledWith({ windowId: 7 });
    await expect(pending).resolves.toBe(true);
    expect(clearNotification).toHaveBeenCalledWith(`${WAITING_NOTE_PREFIX}browser:r1`);
    expect(created.has(OPEN_HINT_NOTE_ID)).toBe(false);
  });

  it('falls back to getLastFocused when lastWindowId is not cached yet', async () => {
    const ctrl = new NotificationController({ isPanelOpen: () => false });
    await ctrl.notifyWaiting('browser', 'r2');

    await expect(ctrl.handleNotificationClick(`${WAITING_NOTE_PREFIX}browser:r2`)).resolves.toBe(true);
    expect(getLastFocused).toHaveBeenCalledTimes(1);
    expect(sidePanelOpen).toHaveBeenCalledWith({ windowId: 42 });
  });

  it('shows toolbar icon guidance notification when chrome.sidePanel.open fails', async () => {
    const ctrl = new NotificationController({ isPanelOpen: () => false });
    ctrl.setLastWindowId(7);
    sidePanelOpen.mockRejectedValueOnce(new Error('sidePanel.open() may only be called in response to a user gesture.'));
    await ctrl.notifyWaiting('browser', 'r3');

    await expect(ctrl.handleNotificationClick(`${WAITING_NOTE_PREFIX}browser:r3`)).resolves.toBe(false);
    expect(clearNotification).toHaveBeenCalledWith(`${WAITING_NOTE_PREFIX}browser:r3`);
    const hint = created.get(OPEN_HINT_NOTE_ID);
    expect(hint).toBeDefined();
    expect(hint?.message).toBe('툴바 아이콘을 눌러 패널을 여세요.');
  });

  it('ignores clicks on unrelated notifications and on the fallback hint itself', async () => {
    const ctrl = new NotificationController({ isPanelOpen: () => false });
    ctrl.setLastWindowId(7);

    await expect(ctrl.handleNotificationClick(OPEN_HINT_NOTE_ID)).resolves.toBe(false);
    await expect(ctrl.handleNotificationClick('unrelated-note')).resolves.toBe(false);
    expect(sidePanelOpen).not.toHaveBeenCalled();
  });
});
