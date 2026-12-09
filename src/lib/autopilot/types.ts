/** Autopilot: a list of items worked through one by one, each written into a ledger by code. */

export type ItemStatus = 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'needs-check';

export interface ResultColumn {
  name: string;
  /** A done item must have a value here. */
  required: boolean;
}

export interface AutopilotLimits {
  /** Tries per item. */
  attempts: number;
  /** Model turns per try. */
  steps: number;
  /** Failures in a row that pause the whole run. */
  failStreak: number;
  /** Minutes one start may run; 0 = no limit. */
  minutes: number;
}

/** At a pay/delete/send control: leave the item for the user, or ask in the panel. */
export type RiskyMode = 'skip' | 'ask';

export interface AutopilotItem {
  /** Position in the list, from 0. */
  id: number;
  text: string;
  status: ItemStatus;
  values: Record<string, string>;
  reason?: string;
  /** What to try next time, kept with a failure and handed to the retry. */
  next?: string;
  attempts: number;
  ms?: number;
  endedAt?: number;
  /** A work log (steps, last screen) is stored for this item. */
  logged?: boolean;
  /** Saved requests of this item (developer tools). */
  requestsId?: string;
}

export interface AutopilotRun {
  id: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  goal: string;
  doneWhen: string;
  /** The plan the user confirmed. */
  plan: string;
  columns: ResultColumn[];
  limits: AutopilotLimits;
  risky: RiskyMode;
  /** Names of risky controls the user allowed at the start (lower case). */
  allowedActions: string[];
  /** The sites the run may touch, as shown to the user. */
  sites: string[];
  items: AutopilotItem[];
  /** Tips from earlier items, handed to later ones (newest five). */
  notes: string[];
  state: 'paused' | 'running' | 'finished';
  pauseReason?: string;
}

/** What was done on one item: kept apart from the result table and deletable on its own. */
export interface ItemLog {
  steps: string[];
  endUrl?: string;
  /** The page when the item ended (kept for items that did not end as done). */
  screenshot?: string;
  answer?: string;
}

export const DEFAULT_LIMITS: AutopilotLimits = { attempts: 2, steps: 20, failStreak: 5, minutes: 0 };
