import type { LaneId, PendingKind } from '../lib/lane';
import type { PanelLanes } from './lanes';

/**
 * A card's show function, wrapped so that the lane lists the card as waiting for the user while
 * it is shown (its tab group turns red) and no longer once it is taken away (null).
 */
export function laneCard<T>(lanes: PanelLanes, lane: LaneId, kind: PendingKind, id: string, show: (card: T | null) => void): (card: T | null) => void {
  return (card) => {
    if (card) lanes.store.addPending(lane, { id, kind });
    else lanes.store.removePending(lane, id);
    lanes.changed();
    show(card);
  };
}
