/**
 * Unified toolbar badge controller (Service Worker is the sole updater).
 *
 * Priority (highest to lowest):
 *   1. Waiting for user: approval / input / browser_waiting -> "!" (amber), or the number of waits
 *      when the session screen counts them (workspaces §7)
 *   2. Terminal working (busy)                              -> "●" (green)
 *   3. Terminal quiet (idle, 30s without output)            -> "●" (gray)
 *   4. Automation run summary (OK / failure count)          -> text + color
 *   5. None                                                 -> ""
 */

export const BADGE_MSG = 'bp-badge';

export const BADGE_TEXT = {
  waiting: '!',
  dot: '●',
} as const;

export const BADGE_COLORS = {
  waiting: '#b26a00',
  busy: '#1a7f37',
  idle: '#6b7280',
} as const;

export type TerminalActivity = 'none' | 'busy' | 'idle';

export interface AutomationBadge {
  text: string;
  color: string;
}

export interface BadgeDisplay {
  text: string;
  color: string;
}

export interface BadgeState {
  attentionIds: ReadonlySet<string>;
  browserWaitingIds: ReadonlySet<string>;
  taskWaiting: boolean;
  terminalActivity: TerminalActivity;
  automationResult: AutomationBadge | null;
  /** Some waits are counted (the session screen reports them): the badge shows how many wait, not "!". */
  countWaits?: boolean;
}

/** The most the badge counts to; beyond it, "9+". */
export const BADGE_COUNT_MAX = 9;

export type BadgeUpdateMessage =
  | { type: typeof BADGE_MSG; kind: 'attention'; id: string; active: boolean; counted?: boolean }
  | { type: typeof BADGE_MSG; kind: 'automation'; result: AutomationBadge | null };

export function isBadgeMessage(raw: unknown): raw is BadgeUpdateMessage {
  if (!raw || typeof raw !== 'object') return false;
  const msg = raw as Record<string, unknown>;
  if (msg.type !== BADGE_MSG) return false;
  if (msg.kind === 'attention') {
    return typeof msg.id === 'string' && msg.id.length > 0 && typeof msg.active === 'boolean' && (msg.counted === undefined || typeof msg.counted === 'boolean');
  }
  if (msg.kind === 'automation') {
    if (msg.result === null) return true;
    if (!msg.result || typeof msg.result !== 'object') return false;
    const r = msg.result as Record<string, unknown>;
    return typeof r.text === 'string' && typeof r.color === 'string';
  }
  return false;
}

export function waitCountText(waits: number): string {
  return waits > BADGE_COUNT_MAX ? `${BADGE_COUNT_MAX}+` : String(waits);
}

export function computeBadge(state: BadgeState): BadgeDisplay {
  const waits = state.attentionIds.size + state.browserWaitingIds.size + (state.taskWaiting ? 1 : 0);
  if (waits > 0) {
    return { text: state.countWaits ? waitCountText(waits) : BADGE_TEXT.waiting, color: BADGE_COLORS.waiting };
  }
  if (state.terminalActivity === 'busy') {
    return { text: BADGE_TEXT.dot, color: BADGE_COLORS.busy };
  }
  if (state.terminalActivity === 'idle') {
    return { text: BADGE_TEXT.dot, color: BADGE_COLORS.idle };
  }
  if (state.automationResult && state.automationResult.text) {
    return { text: state.automationResult.text, color: state.automationResult.color };
  }
  return { text: '', color: '' };
}

/**
 * Service Worker badge state owner. Applies changes exclusively via chrome.action.
 */
export class BadgeController {
  private readonly attentionIds = new Set<string>();
  /** The attention ids the session screen reports one by one: while any is held the badge shows a count. */
  private readonly countedIds = new Set<string>();
  private readonly browserWaitingIds = new Set<string>();
  private taskWaiting = false;
  private terminalActivity: TerminalActivity = 'none';
  private automationResult: AutomationBadge | null = null;
  private applied: BadgeDisplay | null = null;
  private pending: Promise<void> = Promise.resolve();

  getState(): BadgeState {
    return {
      attentionIds: this.attentionIds,
      browserWaitingIds: this.browserWaitingIds,
      taskWaiting: this.taskWaiting,
      terminalActivity: this.terminalActivity,
      automationResult: this.automationResult,
      countWaits: this.countedIds.size > 0,
    };
  }

  getDisplay(): BadgeDisplay {
    return computeBadge(this.getState());
  }

  setAttention(id: string, active: boolean, counted = false): void {
    if (active) this.attentionIds.add(id);
    else this.attentionIds.delete(id);
    if (active && counted) this.countedIds.add(id);
    else this.countedIds.delete(id);
    this.sync();
  }

  clearPanelAttention(): void {
    if (this.attentionIds.size === 0) return;
    this.attentionIds.clear();
    this.countedIds.clear();
    this.sync();
  }

  setBrowserWaiting(requestId: string, waiting: boolean): void {
    if (waiting) this.browserWaitingIds.add(requestId);
    else this.browserWaitingIds.delete(requestId);
    this.sync();
  }

  setTaskWaiting(waiting: boolean): void {
    if (this.taskWaiting === waiting) return;
    this.taskWaiting = waiting;
    this.sync();
  }

  setTerminalActivity(activity: TerminalActivity): void {
    if (this.terminalActivity === activity) return;
    this.terminalActivity = activity;
    this.sync();
  }

  clearTerminalState(): void {
    this.browserWaitingIds.clear();
    this.taskWaiting = false;
    this.terminalActivity = 'none';
    this.sync();
  }

  setAutomationResult(result: AutomationBadge | null): void {
    this.automationResult = result && result.text ? { text: result.text, color: result.color } : null;
    this.sync();
  }

  handleMessage(msg: unknown): boolean {
    if (!isBadgeMessage(msg)) return false;
    if (msg.kind === 'attention') {
      this.setAttention(msg.id, msg.active, msg.counted === true);
    } else {
      this.setAutomationResult(msg.result);
    }
    return true;
  }

  /** Waits for any queued chrome.action badge writes to finish (useful in tests). */
  flush(): Promise<void> {
    return this.pending;
  }

  private sync(): void {
    const next = computeBadge(this.getState());
    if (this.applied && this.applied.text === next.text && this.applied.color === next.color) return;
    this.applied = next;
    this.pending = this.pending
      .then(async () => {
        if (!chrome.action) return;
        if (next.color) {
          await chrome.action.setBadgeBackgroundColor({ color: next.color });
        }
        await chrome.action.setBadgeText({ text: next.text });
      })
      .catch(() => {});
  }
}

// ---------- Panel-side state reporters (never touch chrome.action directly) ----------

export function reportAttention(id: string, active: boolean, counted = false): void {
  const msg: BadgeUpdateMessage = { type: BADGE_MSG, kind: 'attention', id, active, ...(counted ? { counted: true } : {}) };
  chrome.runtime?.sendMessage?.(msg).catch(() => {});
}

export function reportAutomationBadge(result: AutomationBadge | null): void {
  const msg: BadgeUpdateMessage = { type: BADGE_MSG, kind: 'automation', result };
  chrome.runtime?.sendMessage?.(msg).catch(() => {});
}
