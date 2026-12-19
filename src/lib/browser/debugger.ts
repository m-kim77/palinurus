import { t } from '../i18n';
import { tabGuard } from './tab-guard';
/**
 * Thin wrapper over chrome.debugger (Chrome DevTools Protocol) for one tab at a
 * time. Used for trusted mouse/keyboard input and for the network log.
 */
type EventListener = (tabId: number, method: string, params: any) => void;
type DetachListener = (tabId: number, reason: string) => void;

const PROTOCOL = '1.3';
/** A tab no run holds and nobody sent a command to for this long loses the debugger (and its bar). */
export const IDLE_DETACH_MS = 5 * 60_000;

/** A command got no answer in time. Only the wait stopped: the browser may still be carrying it out. */
export class CommandTimeoutError extends Error {}

class DebuggerManager {
  private attached = new Set<number>();
  private pending = new Map<number, Promise<void>>();
  /** How many sessions the tab has had: a command that lost its session reconnects only if nobody else already did. */
  private sessions = new Map<number, number>();
  private eventListeners = new Set<EventListener>();
  private detachListeners = new Set<DetachListener>();
  private changeListeners = new Set<(tabs: number[]) => void>();
  private initialized = false;
  /** Per tab, the timer that detaches it once idle. */
  private idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Per tab, why the user keeps it attached whatever the idle time (network view, held requests). */
  private keeps = new Map<number, Set<string>>();

  /** The tab was just used: its idle time starts again. */
  private touch(tabId: number) {
    clearTimeout(this.idleTimers.get(tabId));
    this.idleTimers.set(tabId, setTimeout(() => void this.idleCheck(tabId), IDLE_DETACH_MS));
  }

  private forget(tabId: number) {
    clearTimeout(this.idleTimers.get(tabId));
    this.idleTimers.delete(tabId);
    this.keeps.delete(tabId);
  }

  private async idleCheck(tabId: number) {
    this.idleTimers.delete(tabId);
    if (!this.attached.has(tabId)) return;
    // A run holding the tab may be waiting on the user or the model: it stays, and is looked at again later.
    if (tabGuard.isGuarded(tabId) || (this.keeps.get(tabId)?.size ?? 0) > 0) return this.touch(tabId);
    await this.detach(tabId);
  }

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
      this.forget(source.tabId);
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
      this.sessions.set(tabId, (this.sessions.get(tabId) ?? 0) + 1);
      this.touch(tabId);
      this.changed();
      await chrome.debugger.sendCommand({ tabId }, 'Network.enable', { maxPostDataSize: 65536 }).catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
      // Page errors (uncaught exceptions, console.error) for the console log.
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable').catch(() => {});
      await chrome.debugger.sendCommand({ tabId }, 'Log.enable').catch(() => {});
      // Only while a run holds the tab: behave as if focused even while the user works in another
      // tab or app, so focus-dependent widgets (autocomplete, menus) still react to input. The run's
      // scope turns it off when it lets go; a tab attached outside a run never gets it.
      if (tabGuard.isGuarded(tabId)) await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    })();
    this.pending.set(tabId, p);
    try {
      await p;
    } finally {
      this.pending.delete(tabId);
    }
  }

  /**
   * Whether our session on the tab still exists. A detach made elsewhere in the extension (the
   * service worker, when another panel closes) is not announced here; this finds out and forgets
   * the tab. No answer in time (a page stopped at a breakpoint, a busy page) says nothing: it counts as alive.
   */
  async probe(tabId: number, timeoutMs: number): Promise<boolean> {
    if (!this.attached.has(tabId)) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' }).then(
      () => true,
      (e: unknown) => !/not attached|detached/i.test(e instanceof Error ? e.message : String(e)),
    );
    const alive = await Promise.race([
      answer,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!alive && this.attached.delete(tabId)) this.changed();
    return alive;
  }

  /** Keeps the tab attached whatever the idle time while `on`, for `reason`. A detach ends every keep. */
  keep(tabId: number, reason: string, on: boolean) {
    const reasons = this.keeps.get(tabId) ?? new Set<string>();
    if (on) this.keeps.set(tabId, new Set([...reasons, reason]));
    else this.keeps.set(tabId, new Set([...reasons].filter((r) => r !== reason)));
    if (!on && this.attached.has(tabId)) this.touch(tabId);
  }

  async detach(tabId: number) {
    if (!this.attached.has(tabId)) return;
    this.attached.delete(tabId);
    this.forget(tabId);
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

  private async command<T>(tabId: number, method: string, params?: object, timeoutMs?: number): Promise<T> {
    this.touch(tabId);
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
  }

  async send<T = any>(tabId: number, method: string, params?: object, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    await this.attach(tabId);
    signal?.throwIfAborted();
    const session = this.sessions.get(tabId);
    try {
      return await this.command<T>(tabId, method, params, timeoutMs);
    } catch (e) {
      const msg = (e as Error).message || String(e);
      if (!SESSION_GONE.test(msg)) throw e;
      // Our session is gone (e.g. the worker detached it when another panel closed); reconnect once.
      // Two calls on one tab can both find it gone: the one that comes second uses the session the first made.
      if (this.sessions.get(tabId) === session) {
        this.attached.delete(tabId);
        this.changed();
      }
      await this.attach(tabId);
      signal?.throwIfAborted();
      return await this.command<T>(tabId, method, params, timeoutMs);
    }
  }

  /**
   * A command for the session that exists, and no other: it never attaches. For state that lives
   * in the session (held requests): a fresh session would not have it, and attaching again would
   * bring back a debugging bar nobody asked for. A lost session is forgotten, which its listeners hear.
   */
  async sendToSession<T = unknown>(tabId: number, method: string, params?: object, timeoutMs?: number): Promise<T> {
    if (!this.attached.has(tabId)) throw new Error(NOT_ATTACHED);
    try {
      return await this.command<T>(tabId, method, params, timeoutMs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (SESSION_GONE.test(msg) && this.attached.delete(tabId)) this.changed();
      throw e;
    }
  }
}

/** The browser's words for a session that no longer exists. */
const SESSION_GONE = /not attached|detached/i;
const NOT_ATTACHED = 'Debugger is not attached to the tab.';

export const debuggerManager = new DebuggerManager();
