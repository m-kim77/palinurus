import { t } from '../i18n';
/**
 * Thin wrapper over chrome.debugger (Chrome DevTools Protocol) for one tab at a
 * time. Used for trusted mouse/keyboard input and for the network log.
 */
type EventListener = (tabId: number, method: string, params: any) => void;
type DetachListener = (tabId: number, reason: string) => void;

const PROTOCOL = '1.3';

/** A command got no answer in time. Only the wait stopped: the browser may still be carrying it out. */
export class CommandTimeoutError extends Error {}

class DebuggerManager {
  private attached = new Set<number>();
  private pending = new Map<number, Promise<void>>();
  private eventListeners = new Set<EventListener>();
  private detachListeners = new Set<DetachListener>();
  private changeListeners = new Set<(tabs: number[]) => void>();
  private initialized = false;

  private changed() {
    const tabs = this.attachedTabs();
    for (const l of this.changeListeners) l(tabs);
  }

  private init() {
    if (this.initialized) return;
    this.initialized = true;
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (source.tabId == null) return;
      for (const l of this.eventListeners) l(source.tabId, method, params);
    });
    chrome.debugger.onDetach.addListener((source, reason) => {
      if (source.tabId == null) return;
      this.attached.delete(source.tabId);
      this.changed();
      for (const l of this.detachListeners) l(source.tabId, reason);
    });
  }

  onEvent(l: EventListener) {
    this.init();
    this.eventListeners.add(l);
    return () => this.eventListeners.delete(l);
  }

  onDetach(l: DetachListener) {
    this.init();
    this.detachListeners.add(l);
    return () => this.detachListeners.delete(l);
  }

  /** Called with the attached tab ids whenever that set changes. */
  onChange(l: (tabs: number[]) => void) {
    this.init();
    this.changeListeners.add(l);
    return () => this.changeListeners.delete(l);
  }

  isAttached(tabId: number) {
    return this.attached.has(tabId);
  }

  attachedTabs() {
    return [...this.attached];
  }

  async attach(tabId: number): Promise<void> {
    this.init();
    if (this.attached.has(tabId)) return;
    const inflight = this.pending.get(tabId);
    if (inflight) return inflight;
    const p = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, PROTOCOL);
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if (/already attached/i.test(msg)) {
          // Chrome says this both when an earlier instance of this panel attached (fine, the
          // session is still ours) and when DevTools or another extension holds the tab.
          const ours = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }).then(
            () => true,
            () => false,
          );
          if (!ours) throw new Error(t('이 탭에 DevTools(또는 다른 확장 프로그램)가 연결되어 있어 제어할 수 없습니다. DevTools를 닫고 다시 시도하세요.', 'DevTools (or another extension) is attached to this tab, so it cannot be controlled. Close DevTools and try again.'));
        } else {
          throw new Error(
            /cannot access|chrome:\/\/|chrome-extension:\/\//i.test(msg)
              ? t('이 페이지(chrome://, 웹스토어 등)는 확장 프로그램이 제어할 수 없습니다.', 'This page (chrome://, the Web Store, …) cannot be controlled by extensions.')
              : `${t('디버거 연결 실패', 'Debugger attach failed')}: ${msg}`,
          );
        }
      }
      this.attached.add(tabId);
      this.changed();
      await chrome.debugger.sendCommand({ tabId }, 'Network.enable', { maxPostDataSize: 65536 }).catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
      // Page errors (uncaught exceptions, console.error) for the console log.
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable').catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, 'Log.enable').catch(() => {});
      // Behave as if focused even while the user works in another tab or app,
      // so focus-dependent widgets (autocomplete, menus) still react to input.
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    })();
    this.pending.set(tabId, p);
    try {
      await p;
    } finally {
      this.pending.delete(tabId);
    }
  }

  async detach(tabId: number) {
    if (!this.attached.has(tabId)) return;
    this.attached.delete(tabId);
    this.changed();
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  async detachAll() {
    await Promise.all([...this.attached].map((t) => this.detach(t)));
  }

  /** Keep the page acting focused while the agent works on it, even if the user is elsewhere. */
  async setFocusEmulation(tabId: number, enabled: boolean) {
    if (!this.attached.has(tabId)) return;
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled }).catch(() => {});
  }

  async send<T = any>(tabId: number, method: string, params?: object, timeoutMs?: number): Promise<T> {
    await this.attach(tabId);
    const run = async () => {
      const cmd = chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;
      if (!timeoutMs || timeoutMs <= 0) return cmd;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          cmd,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new CommandTimeoutError(t(`디버거 명령(${method}) 시간이 초과되었습니다 (${Math.round(timeoutMs / 1000)}초).`, `Debugger command (${method}) timed out after ${timeoutMs}ms.`)));
            }, timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      return await run();
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (!/not attached|detached/i.test(msg)) throw e;
      // Our session is gone (e.g. the worker detached it when another panel closed); reconnect once.
      this.attached.delete(tabId);
      this.changed();
      await this.attach(tabId);
      return await run();
    }
  }
}

export const debuggerManager = new DebuggerManager();
