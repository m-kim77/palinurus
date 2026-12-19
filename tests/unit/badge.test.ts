import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentText = '';
let currentColor = '';
const setBadgeText = vi.fn(async ({ text }: { text: string }) => {
  currentText = text;
});
const setBadgeBackgroundColor = vi.fn(async ({ color }: { color: string }) => {
  currentColor = color;
});
const sendMessage = vi.fn(async (_msg: unknown) => {});

vi.stubGlobal('chrome', {
  action: {
    setBadgeText,
    setBadgeBackgroundColor,
  },
  runtime: {
    sendMessage,
  },
});

const {
  BADGE_COLORS,
  BADGE_MSG,
  BADGE_TEXT,
  BadgeController,
  computeBadge,
  isBadgeMessage,
  reportAttention,
  reportAutomationBadge,
} = await import('../../src/lib/badge');

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe('computeBadge priority', () => {
  it('follows priority: waiting (!) > busy (dot) > idle (gray dot) > automation result > none', () => {
    // None
    expect(
      computeBadge({
        attentionIds: new Set(),
        browserWaitingIds: new Set(),
        taskWaiting: false,
        terminalActivity: 'none',
        automationResult: null,
      }),
    ).toEqual({ text: '', color: '' });

    // Automation result alone
    expect(
      computeBadge({
        attentionIds: new Set(),
        browserWaitingIds: new Set(),
        taskWaiting: false,
        terminalActivity: 'none',
        automationResult: { text: 'OK', color: '#1a7f37' },
      }),
    ).toEqual({ text: 'OK', color: '#1a7f37' });

    // Idle beats automation result
    expect(
      computeBadge({
        attentionIds: new Set(),
        browserWaitingIds: new Set(),
        taskWaiting: false,
        terminalActivity: 'idle',
        automationResult: { text: 'OK', color: '#1a7f37' },
      }),
    ).toEqual({ text: BADGE_TEXT.dot, color: BADGE_COLORS.idle });

    // Busy beats idle & automation result
    expect(
      computeBadge({
        attentionIds: new Set(),
        browserWaitingIds: new Set(),
        taskWaiting: false,
        terminalActivity: 'busy',
        automationResult: { text: 'OK', color: '#1a7f37' },
      }),
    ).toEqual({ text: BADGE_TEXT.dot, color: BADGE_COLORS.busy });

    // Approval/input waiting (!) beats busy
    expect(
      computeBadge({
        attentionIds: new Set(['n1']),
        browserWaitingIds: new Set(),
        taskWaiting: false,
        terminalActivity: 'busy',
        automationResult: { text: 'OK', color: '#1a7f37' },
      }),
    ).toEqual({ text: BADGE_TEXT.waiting, color: BADGE_COLORS.waiting });

    // Browser waiting (!) beats busy
    expect(
      computeBadge({
        attentionIds: new Set(),
        browserWaitingIds: new Set(['req-1']),
        taskWaiting: false,
        terminalActivity: 'busy',
        automationResult: null,
      }),
    ).toEqual({ text: BADGE_TEXT.waiting, color: BADGE_COLORS.waiting });

    // Task waiting (!) beats idle
    expect(
      computeBadge({
        attentionIds: new Set(),
        browserWaitingIds: new Set(),
        taskWaiting: true,
        terminalActivity: 'idle',
        automationResult: null,
      }),
    ).toEqual({ text: BADGE_TEXT.waiting, color: BADGE_COLORS.waiting });
  });
});

describe('BadgeController (Service Worker single updater)', () => {
  beforeEach(() => {
    currentText = '';
    currentColor = '';
    setBadgeText.mockClear();
    setBadgeBackgroundColor.mockClear();
    sendMessage.mockClear();
  });

  it('transitions badge cleanly as waiting, busy, idle, and automation states change', async () => {
    const controller = new BadgeController();

    controller.setAutomationResult({ text: 'OK', color: '#1a7f37' });
    await controller.flush();
    expect(currentText).toBe('OK');
    expect(currentColor).toBe('#1a7f37');

    controller.setTerminalActivity('idle');
    await controller.flush();
    expect(currentText).toBe(BADGE_TEXT.dot);
    expect(currentColor).toBe(BADGE_COLORS.idle);

    controller.setTerminalActivity('busy');
    await controller.flush();
    expect(currentText).toBe(BADGE_TEXT.dot);
    expect(currentColor).toBe(BADGE_COLORS.busy);

    controller.setAttention('a1', true);
    controller.setAttention('a2', true);
    await controller.flush();
    expect(currentText).toBe('!');
    expect(currentColor).toBe(BADGE_COLORS.waiting);

    // Clearing one attention leaves the other active
    controller.setAttention('a1', false);
    await controller.flush();
    expect(currentText).toBe('!');

    // Clearing the second restores busy
    controller.setAttention('a2', false);
    await controller.flush();
    expect(currentText).toBe(BADGE_TEXT.dot);
    expect(currentColor).toBe(BADGE_COLORS.busy);

    // Browser waiting overrides busy and clears back to busy
    controller.setBrowserWaiting('req-1', true);
    await controller.flush();
    expect(currentText).toBe('!');

    controller.setBrowserWaiting('req-1', false);
    await controller.flush();
    expect(currentText).toBe(BADGE_TEXT.dot);
    expect(currentColor).toBe(BADGE_COLORS.busy);

    // Clearing terminal state restores automation result
    controller.clearTerminalState();
    await controller.flush();
    expect(currentText).toBe('OK');

    // Clearing automation result leaves badge empty
    controller.setAutomationResult(null);
    await controller.flush();
    expect(currentText).toBe('');
  });

  it('clears panel attention on panel close without losing browser waiting or terminal activity', async () => {
    const controller = new BadgeController();
    controller.setTerminalActivity('busy');
    controller.setAttention('panel-card', true);
    await controller.flush();
    expect(currentText).toBe('!');

    controller.clearPanelAttention();
    await controller.flush();
    expect(currentText).toBe(BADGE_TEXT.dot);
    expect(currentColor).toBe(BADGE_COLORS.busy);

    controller.setBrowserWaiting('r1', true);
    controller.clearPanelAttention();
    await controller.flush();
    expect(currentText).toBe('!');
  });

  it('handles panel status messages via handleMessage', async () => {
    const controller = new BadgeController();
    const msg1 = { type: BADGE_MSG, kind: 'attention', id: 'n1', active: true } as const;
    expect(isBadgeMessage(msg1)).toBe(true);
    expect(controller.handleMessage(msg1)).toBe(true);
    await controller.flush();
    expect(currentText).toBe('!');

    expect(controller.handleMessage({ type: BADGE_MSG, kind: 'attention', id: 'n1', active: false })).toBe(true);
    await controller.flush();
    expect(currentText).toBe('');

    expect(controller.handleMessage({ type: 'unrelated' })).toBe(false);
  });

  it('panel helpers send messages to Service Worker and never call chrome.action directly', () => {
    reportAttention('n1', true);
    reportAttention('n1', false);
    reportAutomationBadge({ text: 'OK', color: '#1a7f37' });
    reportAutomationBadge(null);

    expect(sendMessage).toHaveBeenCalledWith({ type: BADGE_MSG, kind: 'attention', id: 'n1', active: true });
    expect(sendMessage).toHaveBeenCalledWith({ type: BADGE_MSG, kind: 'attention', id: 'n1', active: false });
    expect(sendMessage).toHaveBeenCalledWith({
      type: BADGE_MSG,
      kind: 'automation',
      result: { text: 'OK', color: '#1a7f37' },
    });
    expect(sendMessage).toHaveBeenCalledWith({ type: BADGE_MSG, kind: 'automation', result: null });
    expect(setBadgeText).not.toHaveBeenCalled();
    expect(setBadgeBackgroundColor).not.toHaveBeenCalled();
  });
});

describe('counted waits (session screen)', () => {
  it('shows how many wait instead of "!" while counted waits are held, and goes back when they clear', async () => {
    const controller = new BadgeController();
    controller.setAttention('wait:a', true, true);
    controller.setAttention('wait:b', true, true);
    controller.setAttention('wait:c', true, true);
    await controller.flush();
    expect(currentText).toBe('3');
    expect(currentColor).toBe(BADGE_COLORS.waiting);

    controller.setAttention('wait:b', false, true);
    await controller.flush();
    expect(currentText).toBe('2');

    controller.setAttention('wait:a', false, true);
    controller.setAttention('wait:c', false, true);
    await controller.flush();
    expect(currentText).toBe('');
  });

  it('counts browser waits and plain attention with them, and stops at 9+', async () => {
    const controller = new BadgeController();
    controller.setAttention('wait:a', true, true);
    controller.setAttention('plain', true);
    controller.setBrowserWaiting('r1', true);
    expect(controller.getDisplay().text).toBe('3');
    for (let n = 0; n < 9; n++) controller.setAttention(`wait:x${n}`, true, true);
    expect(controller.getDisplay().text).toBe('9+');
  });

  it('keeps "!" when nothing is counted', () => {
    const controller = new BadgeController();
    controller.setAttention('plain', true);
    expect(controller.getDisplay().text).toBe('!');
  });

  it('forgets the counted waits when the panel closes', () => {
    const controller = new BadgeController();
    controller.setAttention('wait:a', true, true);
    controller.clearPanelAttention();
    controller.setAttention('plain', true);
    expect(controller.getDisplay().text).toBe('!');
  });

  it('reports a counted wait from the panel and accepts the message', () => {
    sendMessage.mockClear();
    reportAttention('wait:a', true, true);
    expect(sendMessage).toHaveBeenCalledWith({ type: BADGE_MSG, kind: 'attention', id: 'wait:a', active: true, counted: true });
    expect(isBadgeMessage({ type: BADGE_MSG, kind: 'attention', id: 'x', active: true, counted: 'yes' })).toBe(false);
  });
});

describe('sidepanel code never mutates chrome.action badge directly', () => {
  it('has zero chrome.action.setBadge* calls under src/sidepanel/', () => {
    const sidepanelDir = resolve(import.meta.dirname, '../../src/sidepanel');
    const offenders: string[] = [];
    for (const file of collectFiles(sidepanelDir)) {
      const content = readFileSync(file, 'utf8');
      if (/chrome\.action\??\.(setBadgeText|setBadgeBackgroundColor|getBadgeText)/.test(content)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps all chrome.action.setBadge* calls exclusively inside src/lib/badge.ts', () => {
    const srcDir = resolve(import.meta.dirname, '../../src');
    const badgeFile = resolve(srcDir, 'lib/badge.ts');
    const offenders: string[] = [];
    for (const file of collectFiles(srcDir)) {
      if (resolve(file) === badgeFile) continue;
      const content = readFileSync(file, 'utf8');
      if (/chrome\.action\??\.(setBadgeText|setBadgeBackgroundColor|getBadgeText)/.test(content)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
