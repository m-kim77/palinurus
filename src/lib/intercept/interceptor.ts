/**
 * Holds the requests of one site on one tab (debugger Fetch domain) until the user sends,
 * changes or drops them. Lives outside the components: it goes on while another tab of the panel
 * is shown. It is never stored as "on", and it ends when the debugger leaves the tab, which is
 * what happens when the panel closes.
 */
import { debuggerManager } from '../browser/debugger';
import { t } from '../i18n';
import { checkIntercept, continueParams, inScope, interceptPatterns, type InterceptConfig, type PausedRequest, type RequestEdit } from './rules';

export interface InterceptState {
  on: boolean;
  tabId?: number;
  config?: InterceptConfig;
  /** Held requests, oldest first. */
  queue: PausedRequest[];
  /** How many requests went out by themselves after waiting too long, since switching on. */
  autoPassed: number;
  /** Why interception ended without the user switching it off. */
  note?: string;
}

interface PausedEvent {
  requestId: string;
  resourceType?: string;
  responseStatusCode?: number;
  responseErrorReason?: string;
  request?: { url?: string; method?: string; headers?: Record<string, string>; postData?: string; hasPostData?: boolean };
}

const OFF: InterceptState = { on: false, queue: [], autoPassed: 0 };
const COMMAND_TIMEOUT_MS = 5000;
/** How often, while on, the session with the tab is checked to still exist. */
const PROBE_EVERY_MS = 3000;
/** The browser's words for a held request that is no longer there (the page moved on, the tab closed). */
const GONE = /invalid interceptionid|invalid interception id|not attached|detached|no tab with/i;
const RELEASE_ATTEMPTS = 2;

export class Interceptor {
  state: InterceptState = OFF;
  private listeners = new Set<() => void>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private probeTimer: ReturnType<typeof setInterval> | undefined;
  private probing = false;
  /** Held requests whose send or drop is on its way to the browser. */
  private settling = new Set<string>();
  /** Starts and stops run one after another, never across each other. */
  private chain: Promise<unknown> = Promise.resolve();
  /**
   * The tab the browser may be holding requests on for us: from just before interception is
   * enabled until it is disabled again. Wider than "on" at both ends, and a request that is held
   * in those margins is let through at once: nothing may wait where the user cannot see it.
   */
  private engaged: number | undefined;

  constructor() {
    debuggerManager.onEvent((tabId, method, params) => {
      if (method !== 'Fetch.requestPaused' || tabId !== this.engaged) return;
      const event = params as PausedEvent;
      if (this.state.on && tabId === this.state.tabId) this.paused(tabId, event);
      else void this.release(tabId, event);
    });
    // Any way the debugger leaves the tab (tab closed, DevTools opened, "stop debugging", a fresh
    // session after a lost one) ends the browser's interception with it; this state follows.
    debuggerManager.onChange((tabs) => {
      if (this.engaged != null && !tabs.includes(this.engaged)) this.engaged = undefined;
      if (this.state.on && this.state.tabId != null && !tabs.includes(this.state.tabId)) this.reset(t('탭과의 연결이 끊겨 가로채기가 꺼졌습니다.', 'Interception was switched off: the connection to the tab ended.'));
    });
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Clears the word left by an interception that ended without the user asking. */
  dismissNote(): void {
    if (!this.state.on && this.state.note) this.set({ ...this.state, note: undefined });
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  private set(next: InterceptState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    clearInterval(this.probeTimer);
    this.probeTimer = undefined;
  }

  /** "On" must never be shown for a tab whose session is gone: requests would pass unheld while the panel says otherwise. */
  private async probe(tabId: number): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      // A lost session is forgotten by the manager, whose change listener (above) switches this off.
      await debuggerManager.probe(tabId, COMMAND_TIMEOUT_MS);
    } finally {
      this.probing = false;
    }
  }

  private reset(note?: string): void {
    this.clearTimers();
    this.settling.clear();
    this.set({ ...OFF, note });
  }

  /** A command to a tab that may be gone: its failure means the browser released the tab's requests itself. */
  private quietly(tabId: number, method: string, params?: object): Promise<unknown> {
    return debuggerManager.sendToSession(tabId, method, params, COMMAND_TIMEOUT_MS).catch(() => {
      /* the tab is gone or was detached: its requests were released with it */
    });
  }

  /** Starts holding requests of the scope on this tab. Throws, with nothing switched on, when the scope does not name one site. */
  start(tabId: number, config: InterceptConfig, tabUrl?: string): Promise<void> {
    return this.serial(() => this.switchOn(tabId, config, tabUrl));
  }

  /** Lets every held request go and stops holding new ones. Ends up off even when the tab no longer answers. `note` says why, when it was not the user. */
  stop(note?: string): Promise<void> {
    return this.serial(() => this.switchOff(note));
  }

  private async switchOn(tabId: number, config: InterceptConfig, tabUrl?: string): Promise<void> {
    const why = checkIntercept(config, tabUrl);
    if (why) throw new Error(why);
    await this.switchOff();
    this.engaged = tabId;
    try {
      await debuggerManager.send(tabId, 'Fetch.enable', { patterns: interceptPatterns(config), handleAuthRequests: false }, COMMAND_TIMEOUT_MS);
    } catch (e) {
      // The browser may have switched it on all the same (a late answer): make sure it is off.
      await this.disengage(tabId);
      throw e;
    }
    this.clearTimers();
    // Held requests live in this debugger session: it must not leave the tab for being idle.
    debuggerManager.keep(tabId, 'intercept', true);
    this.set({ on: true, tabId, config: { ...config, kinds: [...config.kinds] }, queue: [], autoPassed: 0 });
    this.probeTimer = setInterval(() => void this.probe(tabId), PROBE_EVERY_MS);
  }

  private async switchOff(note?: string): Promise<void> {
    const { on, tabId, queue } = this.state;
    if (!on || tabId == null) return;
    this.reset(note);
    await Promise.all(queue.map((q) => this.quietly(tabId, 'Fetch.continueRequest', { requestId: q.id })));
    await this.disengage(tabId);
  }

  private async disengage(tabId: number): Promise<void> {
    debuggerManager.keep(tabId, 'intercept', false);
    await this.quietly(tabId, 'Fetch.disable');
    if (this.engaged === tabId) this.engaged = undefined;
  }

  private paused(tabId: number, e: PausedEvent): void {
    const cfg = this.state.config;
    // Only outgoing requests of the scope's own site are held. The browser's patterns are a
    // coarse sieve ("shop.test" somewhere in the address), so the host is checked again here.
    const ours = !!cfg && e.responseStatusCode == null && e.responseErrorReason == null && inScope(e.request?.url ?? '', cfg.scope);
    if (ours) this.hold(tabId, e);
    else void this.release(tabId, e);
  }

  private hold(tabId: number, e: PausedEvent): void {
    const request = e.request ?? {};
    const item: PausedRequest = {
      id: e.requestId,
      tabId,
      method: request.method ?? 'GET',
      url: request.url ?? '',
      headers: request.headers ?? {},
      body: request.postData ?? '',
      bodyKnown: !request.hasPostData || request.postData != null,
      resourceType: e.resourceType ?? '',
      pausedAt: Date.now(),
    };
    this.set({ ...this.state, queue: [...this.state.queue.filter((q) => q.id !== item.id), item] });
    this.armAutoPass(item.id);
  }

  /**
   * Lets through a request that is not ours to hold. When the browser does not take the command
   * (twice), the request is still held there: it is shown in the queue, so the user can let it go.
   */
  private async release(tabId: number, e: PausedEvent): Promise<void> {
    for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt += 1) {
      try {
        await debuggerManager.sendToSession(tabId, 'Fetch.continueRequest', { requestId: e.requestId }, COMMAND_TIMEOUT_MS);
        return;
      } catch (err) {
        // Already gone (navigation, tab closed, session lost): nothing is held any more.
        if (GONE.test(err instanceof Error ? err.message : String(err))) return;
      }
    }
    if (this.state.on && this.state.tabId === tabId) this.hold(tabId, e);
  }

  /** Takes a held request out of the queue: this very hold, not a later one of the same request (a redirect is held again under the same id). */
  private take(held: PausedRequest): void {
    if (!this.state.queue.includes(held)) return;
    clearTimeout(this.timers.get(held.id));
    this.timers.delete(held.id);
    this.set({ ...this.state, queue: this.state.queue.filter((q) => q !== held) });
  }

  private async autoPass(id: string): Promise<void> {
    const held = this.state.queue.find((q) => q.id === id);
    if (!held) return;
    try {
      await this.settle(held, 'Fetch.continueRequest', { requestId: id });
      if (this.state.on) this.set({ ...this.state, autoPassed: this.state.autoPassed + 1 });
    } catch {
      // The browser did not take it: settle left the request in the queue and armed the next try.
    }
  }

  /**
   * Sends the command that ends a hold. The request stays in the queue until the browser has
   * taken the command: when it refuses (a header it will not send, say) the request is still held
   * there, and the user's edit is still in front of them to correct. A request the browser no
   * longer knows is simply gone.
   */
  private async settle(held: PausedRequest, method: string, params: object): Promise<void> {
    if (this.settling.has(held.id)) return;
    this.settling.add(held.id);
    clearTimeout(this.timers.get(held.id));
    this.timers.delete(held.id);
    try {
      await debuggerManager.sendToSession(held.tabId, method, params, COMMAND_TIMEOUT_MS);
      this.take(held);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (GONE.test(message)) {
        this.take(held);
        return;
      }
      this.armAutoPass(held.id);
      throw new Error(t(`브라우저가 이 요청을 받아들이지 않았습니다: ${message}`, `The browser did not accept this request: ${message}`));
    } finally {
      this.settling.delete(held.id);
    }
  }

  private armAutoPass(id: string): void {
    const seconds = this.state.config?.autoPassSec ?? 0;
    if (!this.state.on || seconds <= 0 || !this.state.queue.some((q) => q.id === id)) return;
    this.timers.set(id, setTimeout(() => void this.autoPass(id), seconds * 1000));
  }

  /** Lets a held request go, with the user's changes if any. An edit that cannot be sent throws and the request stays held. */
  async send(id: string, edit?: RequestEdit): Promise<void> {
    const held = this.state.queue.find((q) => q.id === id);
    if (!held) return;
    const built = edit ? continueParams(held, edit) : { ok: true as const, params: { requestId: id } };
    if (!built.ok) throw new Error(built.error);
    await this.settle(held, 'Fetch.continueRequest', built.params);
  }

  /** Drops a held request: the page sees it fail. */
  async drop(id: string): Promise<void> {
    const held = this.state.queue.find((q) => q.id === id);
    if (held) await this.settle(held, 'Fetch.failRequest', { requestId: id, errorReason: 'BlockedByClient' });
  }

  /** Lets every held request go unchanged; interception stays on. */
  async sendAll(): Promise<void> {
    const results = await Promise.allSettled(this.state.queue.map((q) => this.send(q.id)));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

export const interceptor = new Interceptor();
