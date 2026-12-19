import type { LaneId } from '../lib/lane';

/**
 * What stops the work of a workspace, whoever runs it: a direct chat run and a delegated run register
 * theirs here, so a card's 중지 (which only knows the lane) reaches them as it reaches an MCP session's calls.
 */
const stops = new Map<LaneId, ReadonlySet<() => void>>();

export const laneStops = {
  /** Returns how to take it back out again (when the run is over). */
  register(lane: LaneId, stop: () => void): () => void {
    stops.set(lane, new Set([...(stops.get(lane) ?? []), stop]));
    return () => {
      const rest = new Set([...(stops.get(lane) ?? [])].filter((s) => s !== stop));
      if (rest.size) stops.set(lane, rest);
      else stops.delete(lane);
    };
  },

  stop(lane: LaneId): void {
    for (const stop of stops.get(lane) ?? []) stop();
  },
};
