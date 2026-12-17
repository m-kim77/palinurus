// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmChoice } from '../../src/lib/agent/allow';
import { setLang } from '../../src/lib/i18n';
import { CardQueue, freshCards, type BridgeCard } from '../../src/sidepanel/card-queue';
import { BridgeConfirmBar, hasBridgeWaitingCard } from '../../src/sidepanel/components/Bridge';
import { CONFIRM_GUARD_MS } from '../../src/sidepanel/components/ConfirmButtons';
import type { BridgePending, BridgeState } from '../../src/sidepanel/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
setLang('en');

const PARENT = { label: 'Claude Code ①', lane: 'L1' };
const DELEGATED = { label: 'Delegated: LM Studio · gemma', lane: 'L2' };

const confirm = (what: string, answers: string[] = []): BridgePending => ({ what, kind: 'click', client: 'Claude Code', answer: (c: ConfirmChoice) => answers.push(`${what}:${c}`) });

describe('the card queue', () => {
  it('keeps every waiter’s card in the order they came, and each waiter takes away only its own', () => {
    const q = new CardQueue();
    const pay = q.slot('a', 'confirm', PARENT);
    const del = q.slot('b', 'confirm', DELEGATED);
    pay(confirm('Pay now'));
    del(confirm('Delete'));
    expect(q.all().map((c) => c.id)).toEqual(['a', 'b']);

    // The delegated run's waiter is done first: the parent's card stays, still first.
    del(null);
    expect(q.all().map((c) => c.id)).toEqual(['a']);
    // A late or repeated take-away of a card already gone changes nothing.
    del(null);
    expect(q.all().map((c) => c.id)).toEqual(['a']);
    pay(null);
    expect(q.all()).toEqual([]);
  });

  it('updates a card in its place instead of moving it to the end', () => {
    const q = new CardQueue();
    const a = q.slot('a', 'confirm', PARENT);
    q.slot('b', 'confirm', DELEGATED)(confirm('Delete'));
    a(confirm('Pay now'));
    a(confirm('Pay now (2)'));
    expect(q.all().map((c) => (c.card as BridgePending).what)).toEqual(['Delete', 'Pay now (2)']);
  });

  it('gives a waiter that asks twice a new card id each time', () => {
    const q = new CardQueue();
    const show = freshCards<BridgePending>('call-1:ask', (id) => q.slot(id, 'confirm', PARENT));
    show(confirm('Step 1'));
    const first = q.all()[0].id;
    show(null);
    show(confirm('Step 2'));
    expect(q.all()[0].id).not.toBe(first);
  });

  it('tells listeners of every change', () => {
    const q = new CardQueue();
    const seen = vi.fn();
    q.subscribe(seen);
    q.slot('a', 'confirm', PARENT)(confirm('x'));
    q.slot('a', 'confirm', PARENT)(null);
    expect(seen).toHaveBeenCalledTimes(2);
  });
});

describe('BridgeConfirmBar', () => {
  let host: HTMLDivElement;
  let root: Root;
  const bridge = (cards: readonly BridgeCard[]) => ({ cards }) as unknown as BridgeState;
  const render = (cards: readonly BridgeCard[]) => act(() => root.render(<BridgeConfirmBar bridge={bridge(cards)} />));
  const allow = () => host.querySelector<HTMLButtonElement>('[data-testid=bridge-confirm-allow]')!;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('shows only the first card, says whose it is and how many more wait', () => {
    const answers: string[] = [];
    render([
      { id: 'a', kind: 'confirm', card: confirm('Pay now', answers), owner: PARENT },
      { id: 'b', kind: 'confirm', card: confirm('Delete', answers), owner: DELEGATED },
    ]);
    expect(host.querySelectorAll('[data-testid=bridge-confirm-bar]')).toHaveLength(1);
    expect(host.textContent).toContain('Pay now');
    expect(host.textContent).not.toContain('Delete');
    expect(host.querySelector('[data-testid=bridge-card-owner]')!.textContent).toContain('Claude Code ①');
    expect(host.querySelector('[data-testid=bridge-card-more]')!.textContent).toContain('1 more');
  });

  it('arms its buttons again when the card shown changes, so a click meant for one never answers the next', () => {
    const answers: string[] = [];
    const pay: BridgeCard = { id: 'a', kind: 'confirm', card: confirm('Pay now', answers), owner: PARENT };
    const del: BridgeCard = { id: 'b', kind: 'confirm', card: confirm('Delete', answers), owner: DELEGATED };
    render([pay, del]);
    act(() => void vi.advanceTimersByTime(CONFIRM_GUARD_MS));
    expect(allow().disabled).toBe(false);

    // The parent's card is answered elsewhere (or expires): the delegated Delete card comes up under the pointer.
    render([del]);
    expect(host.querySelector('[data-testid=bridge-card-owner]')!.textContent).toContain('Delegated: LM Studio · gemma');
    expect(allow().disabled).toBe(true);
    act(() => allow().click());
    expect(answers).toEqual([]);

    act(() => void vi.advanceTimersByTime(CONFIRM_GUARD_MS));
    act(() => allow().click());
    expect(answers).toEqual(['Delete:once']);
  });

  it('is nothing, and no waiting card is reported, with no card', () => {
    render([]);
    expect(host.innerHTML).toBe('');
    expect(hasBridgeWaitingCard(bridge([]))).toBe(false);
    expect(hasBridgeWaitingCard(bridge([{ id: 'a', kind: 'confirm', card: confirm('x'), owner: PARENT }]))).toBe(true);
  });
});

describe('BridgeConfirmBar on a session screen (workspaces §7.1)', () => {
  let host: HTMLDivElement;
  let root: Root;
  const bridge = (cards: readonly BridgeCard[]) => ({ cards }) as unknown as BridgeState;
  const pay: BridgeCard = { id: 'a', kind: 'confirm', card: confirm('Pay now'), owner: PARENT };
  const del: BridgeCard = { id: 'b', kind: 'confirm', card: confirm('Delete'), owner: DELEGATED };
  const onlyL2 = (c: BridgeCard) => c.owner.lane === 'L2';

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows only the cards its filter accepts: another session’s card is not on this screen', () => {
    act(() => root.render(<BridgeConfirmBar bridge={bridge([pay, del])} only={onlyL2} />));

    expect(host.textContent).toContain('Delete');
    expect(host.textContent).not.toContain('Pay now');
    expect(host.querySelector('[data-testid=bridge-card-more]')).toBeNull();
  });

  it('is empty when every waiting card belongs to another screen, and then reports no waiting card', () => {
    act(() => root.render(<BridgeConfirmBar bridge={bridge([pay])} only={onlyL2} />));

    expect(host.innerHTML).toBe('');
    expect(hasBridgeWaitingCard(bridge([pay]), onlyL2)).toBe(false);
    expect(hasBridgeWaitingCard(bridge([pay, del]), onlyL2)).toBe(true);
  });
});
