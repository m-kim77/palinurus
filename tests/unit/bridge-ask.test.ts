import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let badge = '';
const notes = new Set<string>();
vi.stubGlobal('chrome', {
  runtime: { getURL: (p: string) => p },
  notifications: {
    create: vi.fn(async (id: string) => void notes.add(id)),
    clear: vi.fn(async (id: string) => void notes.delete(id)),
  },
  action: {
    getBadgeText: vi.fn(async () => badge),
    setBadgeText: vi.fn(async ({ text }: { text: string }) => void (badge = text)),
    setBadgeBackgroundColor: vi.fn(async () => {}),
  },
});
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

  it('waits long enough to switch windows, and well under the clients’ own time limits', () => {
    expect(ANSWER_WAIT_MS).toBeGreaterThanOrEqual(60_000);
    expect(ANSWER_WAIT_MS).toBeLessThanOrEqual(180_000);
  });
});

describe('attention', () => {
  it('marks the toolbar icon while something waits, and puts back what was there', async () => {
    badge = 'OK';
    const clear = attention('n1', 'Claude Code wants to upload a file');
    await flush();
    expect(badge).toBe('!');
    expect(notes.has('n1')).toBe(true);
    const clear2 = attention('n2', 'and something else');
    await flush();
    clear();
    await flush();
    expect(badge).toBe('!');
    clear2();
    await flush();
    expect(badge).toBe('OK');
    expect(notes.size).toBe(0);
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
