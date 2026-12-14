import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const notes = new Set<string>();
const sentMessages: unknown[] = [];
const setBadgeText = vi.fn(async () => {});
const setBadgeBackgroundColor = vi.fn(async () => {});
vi.stubGlobal('chrome', {
  runtime: {
    getURL: (p: string) => p,
    sendMessage: vi.fn(async (msg: unknown) => {
      sentMessages.push(msg);
    }),
  },
  notifications: {
    create: vi.fn(async (id: string) => void notes.add(id)),
    clear: vi.fn(async (id: string) => void notes.delete(id)),
  },
  action: {
    setBadgeText,
    setBadgeBackgroundColor,
  },
});
const { BADGE_MSG } = await import('../../src/lib/badge');
const { ANSWER_WAIT_MS, MCP_RULE_NAME_MAX, attention, bridgeAsk } = await import('../../src/sidepanel/bridge-ask');

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('bridgeAsk', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const shown: unknown[] = [];
    const cleared = vi.fn();
    const controller = new AbortController();
    const asked = bridgeAsk({ what: 'report.pdf', kind: 'upload', signal: controller.signal, show: (p) => shown.push(p), notify: () => cleared });
    return { shown, cleared, controller, asked };
  };

  it('gives the user’s answer and takes the card and the notice away', async () => {
    const { shown, cleared, asked } = setup();
    const card = shown[0] as { answer: (c: string) => void };
    card.answer('once');
    await expect(asked).resolves.toBe('once');
    expect(shown.at(-1)).toBeNull();
    expect(cleared).toHaveBeenCalled();
  });

  it('stops waiting after a while and says the user has not answered yet, not that they declined', async () => {
    const { shown, cleared, asked } = setup();
    const out = expect(asked).rejects.toThrow(/did not answer.*Palinurus side panel.*call the tool again/s);
    vi.advanceTimersByTime(ANSWER_WAIT_MS);
    await out;
    expect(shown.at(-1)).toBeNull();
    expect(cleared).toHaveBeenCalled();
  });

  it('is a deny when the call is stopped', async () => {
    const { controller, asked } = setup();
    controller.abort();
    await expect(asked).resolves.toBe('deny');
  });

  it('ignores late answers even when Chrome throttles the timeout callback', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const { shown, asked } = setup();
      now.mockReturnValue(600_101);
      (shown[0] as { answer: Function }).answer('once');
      await expect(asked).rejects.toThrow(/응답 없음/);
    } finally {
      now.mockRestore();
    }
  });

  it('expires at ten minutes, ignoring late approvals', async () => {
    const { shown, cleared, asked } = setup();
    const execute = vi.fn();
    const result = expect(asked.then(execute)).rejects.toThrow(/응답 없음/);
    vi.advanceTimersByTime(599_999);
    expect(shown).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await result;
    (shown[0] as { answer: Function }).answer('once');
    expect(execute).not.toHaveBeenCalled();
    expect(cleared).toHaveBeenCalledTimes(1);
  });

  it('cancels on panel close without executing or accepting a late answer', async () => {
    const panel = new EventTarget();
    vi.stubGlobal('window', panel);
    try {
      const { shown, cleared, asked } = setup();
      const execute = vi.fn();
      panel.dispatchEvent(new Event('pagehide'));
      (shown[0] as { answer: Function }).answer('once');
      await expect(asked.then(execute)).rejects.toThrow(/패널 닫힘/);
      expect(execute).not.toHaveBeenCalled();
      expect(shown.at(-1)).toBeNull();
      expect(cleared).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('window', undefined);
    }
  });
});

describe('attention', () => {
  it('reports waiting status to the service worker without mutating chrome.action directly', async () => {
    sentMessages.length = 0;
    setBadgeText.mockClear();
    setBadgeBackgroundColor.mockClear();

    const clear = attention('n1', 'Claude Code wants to upload a file');
    await flush();
    expect(notes.has('n1')).toBe(true);
    expect(sentMessages).toContainEqual({ type: BADGE_MSG, kind: 'attention', id: 'n1', active: true });

    const clear2 = attention('n2', 'and something else');
    await flush();
    expect(sentMessages).toContainEqual({ type: BADGE_MSG, kind: 'attention', id: 'n2', active: true });

    clear();
    await flush();
    expect(sentMessages).toContainEqual({ type: BADGE_MSG, kind: 'attention', id: 'n1', active: false });

    clear2();
    await flush();
    expect(sentMessages).toContainEqual({ type: BADGE_MSG, kind: 'attention', id: 'n2', active: false });
    expect(notes.size).toBe(0);
    expect(setBadgeText).not.toHaveBeenCalled();
    expect(setBadgeBackgroundColor).not.toHaveBeenCalled();
  });
});

describe('bridgeAsk and the rule choice', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  const ask = (what: string) => {
    const shown: { offerRule?: boolean; answer: (c: string) => void }[] = [];
    const asked = bridgeAsk({ what, kind: 'pay', offer: { rule: true }, signal: new AbortController().signal, show: (p) => p && shown.push(p as never), notify: () => () => {} });
    return { card: shown[0], asked };
  };

  it('offers it for a short button name', async () => {
    const { card, asked } = ask('Subscribe');
    expect(card.offerRule).toBe(true);
    card.answer('rule');
    await expect(asked).resolves.toBe('rule');
  });

  it(`does not offer it for a page-controlled name longer than ${MCP_RULE_NAME_MAX} characters, and takes a "rule" answer as once`, async () => {
    const { card, asked } = ask('x'.repeat(MCP_RULE_NAME_MAX + 1));
    expect(card.offerRule).toBe(false);
    card.answer('rule');
    await expect(asked).resolves.toBe('once');
  });
});
