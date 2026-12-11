/**
 * The autonomy level the user picked, and the record of what it let through without asking.
 * The level lives in local storage: every panel of every window reads the same one, and it stays
 * when the browser is closed. Only the side panel writes it: there is no tool of the model or of
 * MCP that changes it.
 */
import { t } from '../i18n';
import { BURST_LIMIT, BURST_WINDOW_MS, DEFAULT_AUTONOMY, decide, isAutonomy, type AllowAction, type AllowKind, type Autonomy, type Decision } from './rules';

const LOG_LOCK = 'palinurus-auto-allow-log';

export const AUTONOMY_KEY = 'autonomy';
const LOG_KEY = 'autoAllowLog';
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
  /** The level that let it through. */
  level?: Autonomy;
  /** Records from before the levels: the site entry of the rule that covered it. */
  pattern?: string;
  /** Who pressed: 'chat', or the name of the MCP client. */
  by: string;
}

export interface AutoAllowState {
  level: Autonomy;
  /** Why the level went back to asking without the user choosing it. */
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

/** The stored level; anything that is not one counts as the default, which asks. */
export async function loadAutonomy(): Promise<Autonomy> {
  const stored = (await chrome.storage.local.get(AUTONOMY_KEY))[AUTONOMY_KEY];
  return isAutonomy(stored) ? stored : DEFAULT_AUTONOMY;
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

const burstNote = (what: string, sameButton: boolean): string =>
  sameButton
    ? t(`"${what.slice(0, 40)}" 버튼이 1분 안에 ${BURST_LIMIT}번 넘게 눌려 '매번 허락 받기'로 돌렸습니다. 설정에서 다시 바꿀 수 있습니다.`, `Back to "Ask every time": "${what.slice(0, 40)}" was pressed more than ${BURST_LIMIT} times within a minute. You can change it again in Settings.`)
    : t("1분 안에 묻지 않고 누른 동작이 너무 많아 '매번 허락 받기'로 돌렸습니다. 설정에서 다시 바꿀 수 있습니다.", 'Back to "Ask every time": too many actions went through unasked within a minute. You can change it again in Settings.');

export class AutoAllow {
  state: AutoAllowState = { level: DEFAULT_AUTONOMY };
  private listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private listening = false;
  /** Fell back to asking after a burst: held here until the user picks a level or storage says another, even if storage could not be written. */
  private forcedLow = false;

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }

  private set(next: AutoAllowState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.chain.then(job, job);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Reads the level (another panel may have changed it) and follows later changes. */
  async init(): Promise<void> {
    if (!this.listening) {
      this.listening = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !(AUTONOMY_KEY in changes)) return;
        const next = changes[AUTONOMY_KEY].newValue;
        const level = isAutonomy(next) ? next : DEFAULT_AUTONOMY;
        if (level !== DEFAULT_AUTONOMY) this.forcedLow = false;
        if (level !== this.state.level) this.set({ level, ended: level === DEFAULT_AUTONOMY ? this.state.ended : undefined });
      });
    }
    const level = await loadAutonomy();
    if (level !== this.state.level) this.set({ ...this.state, level });
  }

  /** The user picked a level. */
  async setLevel(level: Autonomy): Promise<void> {
    await chrome.storage.local.set({ [AUTONOMY_KEY]: level });
    this.forcedLow = false;
    this.set({ level });
  }

  dismissEnded(): void {
    if (this.state.ended) this.set({ level: this.state.level });
  }

  /** Whether this press is let through without asking. A yes is written to the record first; anything else means: ask the user. */
  check(action: PressedAction): Promise<Decision> {
    return this.serial(() => withLogLock(() => this.judge(action)));
  }

  /** Back to asking every time, with the reason shown across the panel. Asked about from this press on, even if storage cannot be written. */
  private async fallBack(ended: string): Promise<void> {
    this.forcedLow = true;
    this.set({ level: DEFAULT_AUTONOMY, ended });
    await chrome.storage.local.set({ [AUTONOMY_KEY]: DEFAULT_AUTONOMY }).catch(() => undefined);
  }

  private async judge(action: PressedAction): Promise<Decision> {
    const now = Date.now();
    let log: AutoAllowEntry[];
    let level: Autonomy;
    try {
      // Read here, not from the state: the level another window set a moment ago counts.
      [log, level] = await Promise.all([loadAllowLog(), loadAutonomy()]);
    } catch {
      // Nothing goes through unrecorded: without the record, the user is asked as usual.
      return { allow: false, reason: 'off' };
    }
    // A level this panel fell back from is not taken up again before the user or storage says so.
    if (this.forcedLow) level = DEFAULT_AUTONOMY;
    // Counted from the record, which every panel shares: two windows do not get a budget each.
    const key = buttonKey(action.url, action.what);
    const lately = log.filter((entry) => now - entry.at < BURST_WINDOW_MS);
    const same = lately.filter((entry) => buttonKey(entry.url, entry.what) === key).map((entry) => entry.at);
    const decision = decide(level, action, now, same, lately.length);
    if (!decision.allow) {
      if (decision.reason === 'burst') await this.fallBack(burstNote(action.what, same.length >= BURST_LIMIT));
      return decision;
    }
    const entry: AutoAllowEntry = {
      at: now,
      tabId: action.tabId,
      tabTitle: action.tabTitle?.slice(0, MAX_TEXT),
      url: safeUrl(action.url),
      what: action.what.slice(0, MAX_TEXT),
      category: decision.category,
      level: decision.level,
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
