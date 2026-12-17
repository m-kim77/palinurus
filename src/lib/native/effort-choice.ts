/**
 * The thinking depth the user last chose for each CLI and account, so the next start or resume of that account uses it
 * (session-screen section 4.4). Local storage; only ids and level names are kept.
 */
import { effortAllowed, type EffortLevel } from './protocol';

export const EFFORT_CHOICES_KEY = 'terminalEffortChoices';
/** More entries than this is not ours: the extras are dropped. */
export const MAX_EFFORT_CHOICES = 64;

export type EffortChoices = Readonly<Record<string, EffortLevel>>;

const SEPARATOR = '|';

/** The key of a CLI's account: `claude|default:claude`, `codex|<account id>`. */
export const effortChoiceKey = (agent: string, accountId: string): string => `${agent}${SEPARATOR}${accountId}`;

const agentOf = (key: string): string => key.slice(0, Math.max(0, key.indexOf(SEPARATOR)));

/** What was read back: entries whose level the CLI of the key does not take, and anything that is not a plain object, are left out. */
export function parseEffortChoices(raw: unknown): EffortChoices {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const kept = Object.entries(raw as Record<string, unknown>)
    .filter(([key, level]) => key.includes(SEPARATOR) && key.length <= 160 && typeof level === 'string' && effortAllowed(agentOf(key), level))
    .slice(0, MAX_EFFORT_CHOICES);
  return Object.fromEntries(kept) as EffortChoices;
}

/** The remembered depth, or '' for "the CLI's own default". */
export function effortChoiceOf(choices: EffortChoices, agent: string, accountId: string): string {
  const key = effortChoiceKey(agent, accountId);
  return Object.hasOwn(choices, key) ? (choices[key] ?? '') : '';
}

/** A new set with the choice made; '' (the CLI's default) or a level the CLI does not take forgets it. */
export function withEffortChoice(choices: EffortChoices, agent: string, accountId: string, level: string): EffortChoices {
  const key = effortChoiceKey(agent, accountId);
  const rest = Object.fromEntries(Object.entries(choices).filter(([k]) => k !== key));
  if (!level || !effortAllowed(agent, level)) return rest;
  return parseEffortChoices({ ...rest, [key]: level });
}

const area = (): chrome.storage.LocalStorageArea | null =>
  typeof chrome !== 'undefined' && chrome.storage?.local ? chrome.storage.local : null;

export async function loadEffortChoices(): Promise<EffortChoices> {
  const local = area();
  if (!local) return {};
  return parseEffortChoices((await local.get(EFFORT_CHOICES_KEY))[EFFORT_CHOICES_KEY]);
}

export async function saveEffortChoices(choices: EffortChoices): Promise<void> {
  await area()?.set({ [EFFORT_CHOICES_KEY]: choices });
}
