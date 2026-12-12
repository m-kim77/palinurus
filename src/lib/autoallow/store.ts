/**
 * The autonomy level the user picked, and the record of what it let through without asking.
 * The level lives in local storage: every panel of every window reads the same one, and it stays
 * when the browser is closed. Only the side panel writes it: there is no tool of the model or of
 * MCP that changes it.
 */
import { t } from '../i18n';
import { BURST_LIMIT, BURST_WINDOW_MS, DEFAULT_AUTONOMY, decide, isAutonomy, kindsOf, policyOf, type ActionCategory, type AllowAction, type AllowKind, type Autonomy, type Decision, type NamedLevel } from './rules';
import { loadRules } from './rule-store';
import type { UserRule } from './user-rules';

export { loadRules, onRulesChange, removeRule, saveRule, storeRules, RULES_KEY, type SaveRuleResult } from './rule-store';

const LOG_LOCK = 'palinurus-auto-allow-log';

export const AUTONOMY_KEY = 'autonomy';
/** The kinds the user moved by hand, read only while the level is 'custom'. */
export const KINDS_KEY = 'autonomyKinds';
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
  category: ActionCategory;
  /** The level that let it through. */
  level?: Autonomy;
  /** The user's rule that let it through, when one did. */
  rule?: Pick<UserRule, 'site' | 'text'>;
  /** Records from before the levels: the site entry of the rule that covered it. */
  pattern?: string;
  /** Who pressed: 'chat', or the name of the MCP client. */
  by: string;
}

export interface AutoAllowState {
  level: Autonomy;
  /** What the level lets through without asking. */
  kinds: readonly AllowKind[];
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

/** The user's own set as stored; only kinds that exist count. */
export async function loadCustomKinds(): Promise<readonly AllowKind[]> {
  return kindsOf('custom', asList((await chrome.storage.local.get(KINDS_KEY))[KINDS_KEY]));
}

const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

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
    ? t(`"${what.slice(0, 40)}" 버튼이 1분 안에 ${BURST_LIMIT}번 넘게 눌려 '매번 묻기'로 돌렸습니다. 설정에서 다시 바꿀 수 있습니다.`, `Back to "Ask every time": "${what.slice(0, 40)}" was pressed more than ${BURST_LIMIT} times within a minute. You can change it again in Settings.`)
    : t("1분 안에 묻지 않고 누른 동작이 너무 많아 '매번 묻기'로 돌렸습니다. 설정에서 다시 바꿀 수 있습니다.", 'Back to "Ask every time": too many actions went through unasked within a minute. You can change it again in Settings.');

const sameKinds = (a: readonly AllowKind[], b: readonly AllowKind[]): boolean => a.length === b.length && a.every((k, i) => k === b[i]);

export class AutoAllow {
  state: AutoAllowState = { level: DEFAULT_AUTONOMY, kinds: kindsOf(DEFAULT_AUTONOMY, []) };
  /** The user's own set as last read, kept for when the level is 'custom'. */
  private custom: readonly AllowKind[] = [];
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
        if (area !== 'local' || !(AUTONOMY_KEY in changes || KINDS_KEY in changes)) return;
        if (KINDS_KEY in changes) this.custom = kindsOf('custom', asList(changes[KINDS_KEY].newValue));
        const next = AUTONOMY_KEY in changes ? changes[AUTONOMY_KEY].newValue : this.state.level;
        const level = isAutonomy(next) ? next : DEFAULT_AUTONOMY;
        if (level !== DEFAULT_AUTONOMY) this.forcedLow = false;
        const kinds = kindsOf(level, this.custom);
        if (level !== this.state.level || !sameKinds(kinds, this.state.kinds)) this.set({ level, kinds, ended: level === DEFAULT_AUTONOMY ? this.state.ended : undefined });
      });
    }
    const [level, custom] = await Promise.all([loadAutonomy(), loadCustomKinds()]);
    this.custom = custom;
    const kinds = kindsOf(level, custom);
    if (level !== this.state.level || !sameKinds(kinds, this.state.kinds)) this.set({ ...this.state, level, kinds });
  }

  /** The user picked a named level: it replaces the custom set. */
  async setLevel(level: NamedLevel): Promise<void> {
    await chrome.storage.local.set({ [AUTONOMY_KEY]: level });
    await chrome.storage.local.remove(KINDS_KEY);
    this.forcedLow = false;
    this.custom = [];
    this.set({ level, kinds: kindsOf(level, []) });
  }

  /** The user clicked a kind's chip: it moves to the other side, and the level becomes their own set. */
  toggleKind(kind: AllowKind): Promise<void> {
    // In turn with every other change and check: two quick presses each start from the other's result.
    return this.serial(() => this.moveKind(kind));
  }

  private async moveKind(kind: AllowKind): Promise<void> {
    // From storage, not this panel's state: another window may have moved a chip a moment ago.
    const [level, custom] = await Promise.all([loadAutonomy(), loadCustomKinds()]);
    const current = kindsOf(level, custom);
    const next = kindsOf('custom', current.includes(kind) ? current.filter((k) => k !== kind) : [...current, kind]);
    await chrome.storage.local.set({ [AUTONOMY_KEY]: 'custom', [KINDS_KEY]: [...next] });
    this.forcedLow = false;
    this.custom = next;
    this.set({ level: 'custom', kinds: next });
  }

  dismissEnded(): void {
    if (this.state.ended) this.set({ level: this.state.level, kinds: this.state.kinds });
  }

  /** Whether this press is let through without asking. A yes is written to the record first; anything else means: ask the user. */
  check(action: PressedAction): Promise<Decision> {
    return this.serial(() => withLogLock(() => this.judge(action)));
  }

  /** Back to asking every time, with the reason shown across the panel. Asked about from this press on, even if storage cannot be written. */
  private async fallBack(ended: string): Promise<void> {
    this.forcedLow = true;
    this.set({ level: DEFAULT_AUTONOMY, kinds: kindsOf(DEFAULT_AUTONOMY, []), ended });
    await chrome.storage.local.set({ [AUTONOMY_KEY]: DEFAULT_AUTONOMY }).catch(() => undefined);
  }

  private async judge(action: PressedAction): Promise<Decision> {
    const now = Date.now();
    let log: AutoAllowEntry[];
    let level: Autonomy;
    let custom: readonly AllowKind[];
    let rules: UserRule[];
    try {
      // Read here, not from the state: the level or rule another window set a moment ago counts.
      [log, level, custom, rules] = await Promise.all([loadAllowLog(), loadAutonomy(), loadCustomKinds(), loadRules()]);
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
    const decision = decide(policyOf(level, custom, rules), action, now, same, lately.length);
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
      ...(decision.rule ? { rule: { site: decision.rule.site, text: decision.rule.text.slice(0, MAX_TEXT) } } : {}),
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
