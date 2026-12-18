/**
 * The cards waiting for the user (approvals, CAPTCHA, identity, vault, personal details) of every
 * MCP session and delegated run, in the order they came. One is shown at a time; each waiter shows
 * and takes away only its own card, by its id, so one waiter can never clear or answer another's.
 */
import { useEffect, useRef, useState } from 'react';
import type { LaneId } from '../lib/lane';
import type { BridgePending } from './bridge-ask';
import type { CaptchaPending } from './captcha-ask';
import type { PersonalPending } from './components/PersonalCard';
import type { IdentityPending, UnlockPending } from './identity-ask';
import type { HiddenItemsPending } from './hidden-items-ask';
import type { TabSlowPending } from './tab-slow-ask';

export interface CardKinds {
  confirm: BridgePending;
  captcha: CaptchaPending;
  identity: IdentityPending;
  unlock: UnlockPending;
  personal: PersonalPending;
  tabslow: TabSlowPending;
  hiddenitems: HiddenItemsPending;
}

export type CardKind = keyof CardKinds;

/** Whose card it is: the session's own label ("Claude Code ①"), or "위임: <model label>" for a delegated run. */
export interface CardOwner {
  label: string;
  lane?: LaneId;
}

export type BridgeCard = { [K in CardKind]: { id: string; kind: K; card: CardKinds[K]; owner: CardOwner } }[CardKind];

/** Cards that only inform: nothing waits on the user. */
export const isNotice = (c: { kind: CardKind }): boolean => c.kind === 'tabslow' || c.kind === 'hiddenitems';

let seq = 1;

/** A card id no other waiter has, for one show-and-take-away. */
export const newCardId = (prefix: string) => `${prefix}#${seq++}`;

/**
 * A show function that takes a fresh card id each time a card is shown after being taken away: a
 * waiter that asks twice shows two cards, each with its own click guard.
 */
export function freshCards<T>(prefix: string, showFor: (id: string) => (card: T | null) => void): (card: T | null) => void {
  let id: string | undefined;
  let show: ((card: T | null) => void) | undefined;
  return (card) => {
    if (card) {
      if (!id) {
        id = newCardId(prefix);
        show = showFor(id);
      }
      show!(card);
    } else if (show) {
      const done = show;
      id = undefined;
      show = undefined;
      done(null);
    }
  };
}

export class CardQueue {
  private cards: readonly BridgeCard[] = [];
  private readonly listeners = new Set<() => void>();

  /** The cards in the order they came; the first is the one shown. A notice (slow tab, hidden fields) never hides a question: it comes after them. */
  all(): readonly BridgeCard[] {
    return [...this.cards.filter((c) => !isNotice(c)), ...this.cards.filter(isNotice)];
  }

  /**
   * The show function of one waiter's card: a card shows it (in place if already there, else last
   * in line), null takes away this card only.
   */
  slot<K extends CardKind>(id: string, kind: K, owner: CardOwner): (card: CardKinds[K] | null) => void {
    return (card) => {
      const at = this.cards.findIndex((c) => c.id === id);
      if (card) {
        const entry = { id, kind, card, owner } as BridgeCard;
        this.cards = at < 0 ? [...this.cards, entry] : this.cards.map((c, i) => (i === at ? entry : c));
      } else if (at >= 0) {
        this.cards = this.cards.filter((c) => c.id !== id);
      } else return;
      for (const l of this.listeners) l();
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** The panel's queue and its cards, re-rendered when they change. */
export function useCardQueue(): { queue: CardQueue; cards: readonly BridgeCard[] } {
  const queue = useRef<CardQueue | null>(null);
  queue.current ??= new CardQueue();
  const [cards, setCards] = useState<readonly BridgeCard[]>([]);
  useEffect(() => {
    const q = queue.current!;
    setCards(q.all());
    return q.subscribe(() => setCards(q.all()));
  }, []);
  return { queue: queue.current, cards };
}
