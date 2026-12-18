import { describe, expect, it } from 'vitest';
import { decidePopup } from '../../src/lib/lane';
import type { Ownership, PopupFacts } from '../../src/lib/lane';

// PopupFacts has no URL field, by design: a popup is never matched to a lane by its address, and
// the same address opened twice shows up only as several open events or windows, which is ambiguous.
const ownership = (table: Record<number, Ownership>) => (tab: number) => table[tab];

/** One lane A that runs and owns tab 1 at version 1, and an idle lane B that owns tab 2. */
const facts = (over: Partial<PopupFacts> = {}): PopupFacts => ({
  openEvents: [],
  unpairedWindows: 1,
  lanes: [
    { id: 'A', running: true },
    { id: 'B', running: false },
  ],
  ownership: ownership({ 1: { lane: 'A', version: 1 }, 2: { lane: 'B', version: 1 } }),
  ...over,
});

describe('popup assignment', () => {
  it('assigns a tab the extension made to the lane that asked', () => {
    const decision = decidePopup(facts({ extensionLane: 'B' }));

    expect(decision).toEqual({ kind: 'assign', lane: 'B', reason: 'extension' });
  });

  it('leaves a tab unassigned when the extension’s lane has ended', () => {
    const decision = decidePopup(facts({ extensionLane: 'gone' }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'lane-ended' });
  });

  it('assigns by a confirmed opener to the lane that still owns it, even with several lanes running', () => {
    const lanes = [
      { id: 'A', running: true },
      { id: 'B', running: true },
    ];

    const decision = decidePopup(facts({ lanes, cdpOpener: { tab: 2, version: 1 } }));

    expect(decision).toEqual({ kind: 'assign', lane: 'B', reason: 'opener' });
  });

  it('leaves a tab unassigned when the opener tab changed owner since it opened the popup', () => {
    const decision = decidePopup(facts({ cdpOpener: { tab: 1, version: 1 }, ownership: ownership({ 1: { lane: 'B', version: 2 } }) }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'owner-changed' });
  });

  it('leaves a tab unassigned when the opener’s owner lane has ended', () => {
    const decision = decidePopup(facts({ cdpOpener: { tab: 1, version: 1 }, lanes: [{ id: 'B', running: true }] }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'lane-ended' });
  });

  it('leaves a tab unassigned when the opener tab is no longer owned', () => {
    const decision = decidePopup(facts({ cdpOpener: { tab: 1, version: 1 }, ownership: ownership({}) }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'owner-changed' });
  });

  it('ignores open events of other tabs and lanes when an opener is confirmed', () => {
    const lanes = [
      { id: 'A', running: true },
      { id: 'B', running: true },
    ];

    const decision = decidePopup(facts({ lanes, cdpOpener: { tab: 1, version: 1 }, openEvents: [{ tab: 2, version: 1 }], unpairedWindows: 2 }));

    expect(decision).toEqual({ kind: 'assign', lane: 'A', reason: 'opener' });
  });

  it('gives each of two lanes opening popups at the same time its own popup', () => {
    const lanes = [
      { id: 'A', running: true },
      { id: 'B', running: true },
    ];
    const both = facts({ lanes, openEvents: [{ tab: 1, version: 1 }, { tab: 2, version: 1 }], unpairedWindows: 2 });

    const first = decidePopup({ ...both, cdpOpener: { tab: 1, version: 1 } });
    const second = decidePopup({ ...both, cdpOpener: { tab: 2, version: 1 } });

    expect(first).toEqual({ kind: 'assign', lane: 'A', reason: 'opener' });
    expect(second).toEqual({ kind: 'assign', lane: 'B', reason: 'opener' });
  });

  it('leaves a popup unassigned when the opener tab changed hands between the open event and the decision', () => {
    const movedToB = ownership({ 1: { lane: 'B', version: 2 }, 2: { lane: 'B', version: 1 } });

    const decision = decidePopup(facts({ cdpOpener: { tab: 1, version: 1 }, openEvents: [{ tab: 1, version: 1 }], ownership: movedToB }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'owner-changed' });
  });

  it('never gives the previous owner’s popup to the new owner, even if the new owner also opened one', () => {
    const movedToB = ownership({ 1: { lane: 'B', version: 2 } });
    const events = [{ tab: 1, version: 1 }, { tab: 1, version: 2 }];

    const decision = decidePopup(facts({ cdpOpener: { tab: 1, version: 2 }, openEvents: events, unpairedWindows: 2, ownership: movedToB }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'ambiguous' });
  });

  it('leaves a popup unassigned when the opener is stale and the same tab has an open event at another version', () => {
    const decision = decidePopup(facts({ cdpOpener: { tab: 1, version: 1 }, openEvents: [{ tab: 1, version: 1 }, { tab: 1, version: 2 }] }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'ambiguous' });
  });

  it('assigns a lone window-open event to the only running lane when one window matches it', () => {
    const decision = decidePopup(facts({ openEvents: [{ tab: 1, version: 1 }] }));

    expect(decision).toEqual({ kind: 'assign', lane: 'A', reason: 'sole-run' });
  });

  it('leaves a window unassigned when several windows appeared for one open event', () => {
    const decision = decidePopup(facts({ openEvents: [{ tab: 1, version: 1 }], unpairedWindows: 2 }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'ambiguous' });
  });

  it('leaves a window unassigned when two open events could be its source', () => {
    const decision = decidePopup(facts({ openEvents: [{ tab: 1, version: 1 }, { tab: 1, version: 1 }] }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'ambiguous' });
  });

  it('does not take the oldest request: two open events from two tabs for one window stay unassigned', () => {
    const decision = decidePopup(facts({ openEvents: [{ tab: 2, version: 1 }, { tab: 1, version: 1 }], unpairedWindows: 1 }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'ambiguous' });
  });

  it('leaves a window unassigned when two lanes run, though only one saw an open event', () => {
    const lanes = [
      { id: 'A', running: true },
      { id: 'B', running: true },
    ];

    const decision = decidePopup(facts({ lanes, openEvents: [{ tab: 1, version: 1 }] }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'not-sole-run' });
  });

  it('leaves a window unassigned when the open event came from a lane that is not the running one', () => {
    const decision = decidePopup(facts({ openEvents: [{ tab: 2, version: 1 }] }));

    expect(decision).toEqual({ kind: 'unassigned', reason: 'not-sole-run' });
  });

  it('leaves a window unassigned when nothing was observed, however few lanes run', () => {
    const decision = decidePopup(facts());

    expect(decision).toEqual({ kind: 'unassigned', reason: 'no-evidence' });
  });
});
