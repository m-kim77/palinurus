/** How many delegated runs may go at once (§4.5): over all connections, and per connection. */
import { MAX_RUNS, MAX_RUNS_PER_CONNECTION } from './limits';

/** A run that holds a place: started, or being started. */
export interface Slot {
  run: string;
  connection: string;
}

export interface CapacityLimits {
  total: number;
  perConnection: number;
}

export const CAPACITY: CapacityLimits = { total: MAX_RUNS, perConnection: MAX_RUNS_PER_CONNECTION };

/** Which limit a new run on `connection` would break; undefined when there is room. */
export function capacityBusy(slots: readonly Slot[], connection: string, limits: CapacityLimits = CAPACITY): 'total' | 'connection' | undefined {
  if (slots.length >= limits.total) return 'total';
  if (slots.filter((s) => s.connection === connection).length >= limits.perConnection) return 'connection';
  return undefined;
}
