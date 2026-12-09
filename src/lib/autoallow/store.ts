/**
 * The auto-allow rule that is on now, and the record of what it let through.
 * The rule lives in session storage: it is shared by the panels of every window, survives the
 * panel being closed, and is gone when the browser is. Only the side panel writes it: there is
 * no tool of the model or of MCP that switches it on.
 */
import { t } from '../i18n';
import { BURST_LIMIT, BURST_WINDOW_MS, decide, newRule, ruleActive, type AllowAction, type AllowKind, type AutoAllowRule, type Decision } from './rules';

const LOG_LOCK = 'palinurus-auto-allow-log';

const RULE_KEY = 'autoAllow';
const LOG_KEY = 'autoAllowLog';
const LAST_KEY = 'autoAllowLast';
export const MAX_LOG = 300;
const MAX_TEXT = 200;
const MAX_URL = 500;

/** One action that was let through without asking. */
export interface AutoAllowEntry {
  at: number;
  tabId?: number;
  tabTitle?: string;
  url: string;
  /** The button's name. */
  what: string;
  category: AllowKind;
  /** The site entry of the rule that covered it. */
  pattern: string;
  /** Who pressed: 'chat', or the name of the MCP client. */
  by: string;
}

/** What the user typed the last time, to fill the form with. Never whether it was on. */
export interface AutoAllowLast {
  sites: string;
  kinds: AllowKind[];
  hours: number;
}

export interface AutoAllowState {
  rule?: AutoAllowRule;
  /** Why it went off without the user switching it off. */
  ended?: string;
}

export interface PressedAction extends AllowAction {
  tabId?: number;
  tabTitle?: string;
  by: string;
}

/** The record, newest first. */
export async function loadAllowLog(): Promise<AutoAllowEntry[]> {
  const stored = (await chrome.storage.local.get(LOG_KEY))[LOG_KEY];
  return Array.isArray(stored) ? (stored as AutoAllowEntry[]) : [];
}

/** Calls back whenever the record changes (this panel or another); returns how to stop. */
export function onAllowLogChange(listener: () => void): () => void {
  const onChanged = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && LOG_KEY in changes) listener();
  };
  chrome.storage.onChanged.addListener(onChanged);
  return () => chrome.storage.onChanged.removeListener(onChanged);
}

export async function clearAllowLog(): Promise<void> {
  await chrome.storage.local.remove(LOG_KEY);
}

export async function loadAllowLast(): Promise<AutoAllowLast | undefined> {
  const stored = (await chrome.storage.local.get(LAST_KEY))[LAST_KEY] as AutoAllowLast | undefined;
  return stored && typeof stored.sites === 'string' && Array.isArray(stored.kinds) ? stored : undefined;
}

/** The address as the record keeps it: where the button was, never the values in the query, a fragment or a login in the address. */
const safeUrl = (url: string | undefined): string => {
  try {
    const u = new URL(url ?? '');
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, '…');
    u.hash = '';
    u.username = '';
    u.password = '';
    return u.href.slice(0, MAX_URL);
  } catch {
    return '';
  }
};

/** The same button: the same name on the same site. */
const buttonKey = (url: string | undefined, what: string): string => {
  try {
    return `${new URL(url ?? '').origin}|${what.slice(0, MAX_TEXT)}`;
  } catch {
    return `|${what.slice(0, MAX_TEXT)}`;
  }
};

/** One panel at a time reads and writes the record, so that no press is lost or counted short when several windows work at once. */
function withLogLock<T>(job: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  return locks ? (locks.request(LOG_LOCK, job) as Promise<T>) : job();
}

const ruleId = (rule: AutoAllowRule): string => `${rule.startedAt}|${rule.until}|${rule.sites.join(',')}`;

const burstNote = (what: string, sameButton: boolean): string =>
  sameButton
    ? t(`"${what.slice(0, 40)}" 버튼이 1분 안에 ${BURST_LIMIT}번 넘게 눌려 자동 허용을 껐습니다. 다시 켜기 전까지는 하나씩 묻습니다.`, `Auto-allow switched off: "${what.slice(0, 40)}" was pressed more than ${BURST_LIMIT} times within a minute. Each press is asked about until you switch it on again.`)
    : t('1분 안에 자동 허용한 동작이 너무 많아 자동 허용을 껐습니다. 다시 켜기 전까지는 하나씩 묻습니다.', 'Auto-allow switched off: too many actions were let through within a minute. Each press is asked about until you switch it on again.');

const TIME_OVER = () => t('정한 시간이 지나 자동 허용이 꺼졌습니다.', 'Auto-allow switched off: its time is over.');

export class AutoAllow {
  state: AutoAllowState = {};
  private listeners = new Set<() => void>();
  /** A rule this panel was told to stop but could not remove from storage: never taken up here again. */
  private refused: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private listening = false;

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  private set(next: AutoAllowState): void {
    this.state = next;
    clearTimeout(this.timer);
    this.timer = undefined;
    // Its end is kept by a timer here and checked again at every press: a sleeping panel must not let a rule outlive its time.
    if (next.rule) this.timer = setTimeout(() => void this.expire(), Math.max(0, next.rule.until - Date.now()));
    for (const l of this.listeners) l();
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Reads the rule that is on (another panel may have switched it on or off) and follows later changes. */
  async init(): Promise<void> {
    if (!this.listening) {
      this.listening = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'session' && RULE_KEY in changes) this.adopt(changes[RULE_KEY].newValue as AutoAllowRule | undefined);
      });
    }
    this.adopt((await chrome.storage.session.get(RULE_KEY))[RULE_KEY] as AutoAllowRule | undefined);
  }

  /** Takes what storage holds as the rule, if it is one that could have been made here and is not over. */
  private adopt(stored: AutoAllowRule | undefined): void {
    const now = Date.now();
    const rule = ruleActive(stored, now) && ruleId(stored) !== this.refused ? stored : undefined;
    if (JSON.stringify(rule) === JSON.stringify(this.state.rule)) return;
    if (rule) return this.set({ rule });
    // Gone from storage: switched off in another panel, or its time ran out there a moment before it did here.
    const timeOver = !!this.state.rule && !ruleActive(this.state.rule, now);
    this.set({ ended: timeOver ? TIME_OVER() : this.state.ended });
  }

  /** Switches auto-allow on. Returns why it could not be, in words for the user, or null. */
  async start(sitesText: string, kinds: readonly AllowKind[], hours: number): Promise<string | null> {
    const made = newRule(sitesText, kinds, hours, Date.now());
    if (!made.ok) return made.error;
    await chrome.storage.session.set({ [RULE_KEY]: made.rule });
    this.set({ rule: made.rule });
    const last: AutoAllowLast = { sites: made.rule.sites.join('\n'), kinds: made.rule.kinds, hours };
    // Only a convenience for the next time the form is opened.
    await chrome.storage.local.set({ [LAST_KEY]: last }).catch(() => undefined);
    return null;
  }

  /** Switches it off at once. `ended` says why, when it was not the user. */
  async stop(ended?: string): Promise<void> {
    const rule = this.state.rule;
    // Off here first: no press judged from now on gets a yes while storage is written.
    this.set({ ended });
    try {
      await chrome.storage.session.remove(RULE_KEY);
    } catch {
      // Still in storage: this panel will not take it up again, and the user is told where it may still be on.
      this.refused = rule ? ruleId(rule) : undefined;
      this.set({
        ended: t(
          '자동 허용을 이 패널에서는 껐지만 저장소에서 지우지 못했습니다. 다른 창의 패널에서는 켜져 있을 수 있습니다. 그 창에서 끄거나 브라우저를 다시 시작하세요.',
          'Auto-allow is off in this panel, but it could not be removed from storage: a panel in another window may still have it on. Turn it off there, or restart the browser.',
        ),
      });
    }
  }

  dismissEnded(): void {
    if (!this.state.rule && this.state.ended) this.set({});
  }

  private async expire(): Promise<void> {
    if (this.state.rule && !ruleActive(this.state.rule, Date.now())) await this.stop(TIME_OVER());
  }

  /** Whether this press is let through without asking. A yes is written to the record first; anything else means: ask the user. */
  check(action: PressedAction): Promise<Decision> {
    return this.serial(() => withLogLock(() => this.judge(action)));
  }

  private async judge(action: PressedAction): Promise<Decision> {
    const now = Date.now();
    let log: AutoAllowEntry[];
    try {
      log = await loadAllowLog();
    } catch {
      // Nothing goes through unrecorded: without the record, the user is asked as usual.
      return { allow: false, reason: 'off' };
    }
    // Counted from the record, which every panel shares: two windows do not get a budget each.
    const key = buttonKey(action.url, action.what);
    const lately = log.filter((entry) => now - entry.at < BURST_WINDOW_MS);
    const same = lately.filter((entry) => buttonKey(entry.url, entry.what) === key).map((entry) => entry.at);
    const decision = decide(this.state.rule, action, now, same, lately.length);
    if (!decision.allow) {
      if (decision.reason === 'expired') await this.expire();
      if (decision.reason === 'burst') await this.stop(burstNote(action.what, same.length >= BURST_LIMIT));
      return decision;
    }
    const entry: AutoAllowEntry = {
      at: now,
      tabId: action.tabId,
      tabTitle: action.tabTitle?.slice(0, MAX_TEXT),
      url: safeUrl(action.url),
      what: action.what.slice(0, MAX_TEXT),
      category: decision.category,
      pattern: decision.pattern,
      by: action.by.slice(0, MAX_TEXT),
    };
    try {
      await chrome.storage.local.set({ [LOG_KEY]: [entry, ...log].slice(0, MAX_LOG) });
    } catch {
      return { allow: false, reason: 'off' };
    }
    return decision;
  }
}

export const autoAllow = new AutoAllow();
