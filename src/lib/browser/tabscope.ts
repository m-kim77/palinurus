/**
 * The tabs one chat may use. The agent works in `current`; it can switch to another tab of the
 * scope or open a new one (which joins the scope), and never sees any other tab, whichever tab
 * the user happens to be looking at. Tabs are named T1, T2… for the model; the numbers stay the
 * same for the whole chat (the alias map belongs to the chat), so "T2" in an earlier message
 * still means the same tab later.
 */
import { BrowserController, isControllableUrl, webUrl } from './actions';
import { MAX_AGENT_TABS } from './agent-tabs';
import { debuggerManager } from './debugger';
import { policyFor, shown, type MaskContext } from '../mask';
import { dialogs } from './dialogs';
import { newTabs } from './newtabs';
import { tabGuard } from './tab-guard';
import { tabHealth } from './tab-health';
import { t as i18n } from '../i18n';

export interface ScopeTab {
  id: number;
  alias: string;
  title: string;
  url: string;
  current: boolean;
  /** Chrome has not answered for this tab yet (list_tabs outside the queue). */
  checking?: boolean;
  /** Chrome no longer has the tab; it stays listed until the run's own pass removes it. */
  closed?: boolean;
}

/** T1, T2…: assigned in the order tabs first appear in a chat and never reused. */
export function aliasFor(aliases: Map<number, number>, id: number): string {
  let n = aliases.get(id);
  if (n == null) {
    n = Math.max(0, ...aliases.values()) + 1;
    aliases.set(id, n);
  }
  return `T${n}`;
}

export class TabScope {
  private ids: number[];
  current: number;
  private controllers = new Map<number, BrowserController>();
  /** Tabs set up for a run (dialogs answered, tabs they open joining the scope, kept from being discarded by the shared tabGuard). */
  private guarded = new Set<number>();
  private running = false;
  /** Tabs a page of the scope opened during the run, not yet reported to the model. */
  private openedByPage: number[] = [];
  /** Tabs opened by the AI (open_tab) or by a page during the run; only these may be closed via close_tab. */
  private closable: Set<number>;
  /** Concurrent limit on agent-opened (closable) tabs in this scope. */
  private readonly maxAgentTabs: number;
  private onReplaced = (added: number, removed: number) => this.replace(removed, added);

  constructor(
    ids: number[],
    current: number,
    private aliases: Map<number, number>,
    private opts: {
      signal?: AbortSignal;
      closable?: Set<number>;
      maxAgentTabs?: number;
      onChange?: (ids: number[], current: number) => void;
      onAgentTabOpened?: (tabId: number) => void;
      onAgentTabClosed?: (tabId: number) => void;
      onTabUsed?: (tabId: number) => void;
      onTabReplaced?: (oldId: number, newId: number) => void;
      /** Adopt a tab a page opened only when Chrome names one of this scope's tabs as its opener (MCP lanes). */
      ownOpenerOnly?: boolean;
    } = {},
  ) {
    this.ids = [...new Set(ids)];
    this.current = this.ids.includes(current) ? current : this.ids[0];
    this.closable = opts.closable ?? new Set<number>();
    this.maxAgentTabs = opts.maxAgentTabs ?? MAX_AGENT_TABS;
    for (const id of this.ids) aliasFor(aliases, id);
  }

  get size() {
    return this.ids.length;
  }

  all() {
    return [...this.ids];
  }

  has(id: number) {
    return this.ids.includes(id);
  }

  alias(id: number) {
    return aliasFor(this.aliases, id);
  }

  /** The tab id for what the model wrote: "T2", "t2", "2" or 2. Undefined when it is not a tab of this scope. */
  resolve(ref: unknown): number | undefined {
    const m = /^\s*t?\s*(\d+)\s*$/i.exec(String(ref ?? ''));
    if (!m) return undefined;
    const n = Number(m[1]);
    for (const id of this.ids) if (this.aliases.get(id) === n) return id;
    return undefined;
  }

  browser(id = this.current): BrowserController {
    let b = this.controllers.get(id);
    if (!b) {
      b = new BrowserController(id, this.opts.signal);
      // A link that opens a new tab opens one: newTabs adds it to the scope.
      b.keepNewTabs = false;
      this.controllers.set(id, b);
    }
    return b;
  }

  switchTo(id: number) {
    if (!this.has(id)) throw new Error(`Tab ${id} is not one of this chat's tabs.`);
    this.current = id;
    this.opts.onTabUsed?.(id);
    this.changed();
  }

  add(id: number) {
    if (this.has(id)) return;
    this.ids.push(id);
    aliasFor(this.aliases, id);
    if (this.running) void this.guard(id);
    this.changed();
  }

  remove(id: number) {
    if (!this.has(id)) return;
    this.ids = this.ids.filter((x) => x !== id);
    this.closable.delete(id);
    this.controllers.delete(id);
    if (this.current === id && this.ids.length) this.current = this.ids[0];
    this.changed();
  }

  /** Agent-opened (closable) tabs currently in this scope. */
  closableIds(): number[] {
    return this.ids.filter((id) => this.closable.has(id));
  }

  /** Whether `id` was opened by the AI or a page (and is therefore allowed to be closed by close_tab). */
  canClose(id: number): boolean {
    return this.has(id) && this.closable.has(id) && this.ids.length > 1;
  }

  /** Closes a tab opened by the AI or by a page. Refuses user-picked tabs and the last remaining tab. */
  async close(id: number): Promise<void> {
    if (!this.has(id)) throw new Error('That tab is not one of your tabs.');
    if (this.ids.length <= 1) throw new Error('Cannot close the last remaining tab.');
    if (!this.closable.has(id)) throw new Error('Cannot close that tab: only tabs this conversation opened (with open_tab, or a page during its calls) can be closed, never one the user picked or another MCP client opened.');
    if (this.guarded.has(id)) this.unguard(id);
    this.remove(id);
    this.opts.onAgentTabClosed?.(id);
    await chrome.tabs.remove(id).catch(() => {});
  }

  /** Chrome swapped the tab for another (prerendered page, discarded tab reloaded): same tab, new id. */
  replace(oldId: number, newId: number) {
    if (!this.has(oldId)) return;
    this.ids = this.ids.map((x) => (x === oldId ? newId : x));
    if (this.closable.has(oldId)) {
      this.closable.delete(oldId);
      this.closable.add(newId);
    }
    const n = this.aliases.get(oldId);
    if (n != null) {
      this.aliases.delete(oldId);
      this.aliases.set(newId, n);
    }
    const b = this.controllers.get(oldId);
    if (b) {
      b.tabId = newId;
      this.controllers.delete(oldId);
      this.controllers.set(newId, b);
    }
    if (this.current === oldId) this.current = newId;
    if (this.running && this.guarded.has(oldId)) {
      this.unguard(oldId, false);
      void this.guard(newId, oldId);
    }
    tabHealth.move(oldId, newId);
    this.opts.onTabReplaced?.(oldId, newId);
    this.changed();
  }

  /** The tabs that are still open, in order; closed ones leave the scope. */
  async list(): Promise<ScopeTab[]> {
    const out: ScopeTab[] = [];
    for (const id of this.all()) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) {
        this.remove(id);
        continue;
      }
      out.push({ id, alias: this.alias(id), title: tab.title ?? '', url: tab.url ?? tab.pendingUrl ?? '', current: id === this.current });
    }
    return out;
  }

  /** One line per tab for the model. */
  /** One line per tab; each address masked under the policy of its own site. */
  static describe(tabs: ScopeTab[], ctx: MaskContext): string {
    return tabs.map((t) => (t.checking ? `${t.alias} ${i18n('(확인 중)', '(checking)')}` : t.closed ? `${t.alias} ${i18n('(닫힘)', '(closed)')}` : `${t.alias} "${t.title ? shown('text', t.title, policyFor(t.url, ctx)) : '(no title)'}" — ${t.url ? shown('url', t.url, policyFor(t.url, ctx)) : '(empty)'}${t.current ? ' (current)' : ''}${isControllableUrl(t.url) ? '' : ' (cannot be controlled; navigate it to a web page first)'}`)).join('\n');
  }

  /** Counts still-open agent-opened (closable) tabs in scope, pruning any closed externally. */
  private async countAliveClosable(): Promise<number> {
    let alive = 0;
    for (const id of this.closableIds()) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) {
        this.remove(id);
        this.opts.onAgentTabClosed?.(id);
        continue;
      }
      alive += 1;
    }
    return alive;
  }

  /** Ends when the open before it has made its tab (or failed): the limit check and the create run one at a time. */
  private openGate: Promise<unknown> = Promise.resolve();

  /** Opens url in a new background tab next to the current one; the tab joins the scope and becomes current. */
  async open(url: string): Promise<number> {
    // Checked before the tab exists, so a refused address leaves no empty tab behind.
    url = webUrl(url);
    // The count is awaited, so two opens at limit-1 would both pass it: each waits for the one before.
    const made = this.openGate.then(() => this.createAgentTab());
    this.openGate = made.catch(() => undefined);
    const id = await made;
    await this.browser(id).navigate(url);
    return id;
  }

  /** The limit check and the new blank tab, entered in the scope in the same step. */
  private async createAgentTab(): Promise<number> {
    if (Number.isFinite(this.maxAgentTabs) && (await this.countAliveClosable()) >= this.maxAgentTabs) {
      throw new Error(
        `Agent tab limit reached (${this.maxAgentTabs} tabs open). Close an unused tab and try again.`,
      );
    }
    const near = await chrome.tabs.get(this.current).catch(() => null);
    // No openerTabId: newTabs would otherwise report it as a tab the page opened.
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(near ? { windowId: near.windowId, index: near.index + 1 } : {}) });
    if (tab.id == null) throw new Error('Chrome did not open the tab.');
    this.add(tab.id);
    this.closable.add(tab.id);
    this.opts.onAgentTabOpened?.(tab.id);
    this.switchTo(tab.id);
    return tab.id;
  }

  /** A page of the scope opened this tab (target=_blank, window.open, a popup): it joins the scope. */
  private pageOpened(id: number) {
    if (!this.running || this.has(id)) return;
    this.add(id);
    this.closable.add(id);
    this.opts.onAgentTabOpened?.(id);
    this.openedByPage.push(id);
  }

  /** The tabs pages opened since the last call, for the model: "T2 — url" each; then forgotten. */
  async takeOpened(ctx: MaskContext): Promise<string[]> {
    const ids = this.openedByPage.splice(0);
    const out: string[] = [];
    for (const id of ids) {
      if (!this.has(id)) continue;
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) continue;
      const url = tab.pendingUrl || tab.url;
      out.push(`${this.alias(id)} — ${url ? shown('url', url, policyFor(url, ctx)) : '(loading)'}`);
    }
    return out;
  }

  /** Sets every tab up for a run; tabs that join later are set up when they join. */
  async begin() {
    this.running = true;
    this.opts.onTabUsed?.(this.current);
    chrome.tabs.onReplaced.addListener(this.onReplaced);
    await Promise.all(this.ids.map((id) => this.guard(id)));
  }

  end() {
    this.running = false;
    chrome.tabs.onReplaced.removeListener(this.onReplaced);
    for (const id of [...this.guarded]) this.unguard(id);
  }

  /** `movedFrom`: the tab replaces that one, so the discard guard moves with it instead of starting again. */
  private async guard(id: number, movedFrom?: number) {
    if (this.guarded.has(id)) return;
    this.guarded.add(id);
    // Answer page dialogs, and add the tabs and windows the page opens to the scope.
    dialogs.begin(id);
    newTabs.begin(id, (opened) => this.pageOpened(opened), { ownOpener: this.opts.ownOpenerOnly, owner: this });
    void debuggerManager.setFocusEmulation(id, true);
    // A background tab must not be discarded to save memory halfway through a run. A failure to set this is recorded by the guard and does not stop the run.
    await (movedFrom === undefined ? tabGuard.acquire(id, this) : tabGuard.move(movedFrom, id, this));
  }

  private unguard(id: number, release = true) {
    this.guarded.delete(id);
    if (release) tabGuard.release(id, this);
    dialogs.end(id);
    newTabs.end(id, this);
    void debuggerManager.setFocusEmulation(id, false);
  }

  private changed() {
    this.opts.onChange?.(this.all(), this.current);
  }
}
