/** Which saved value fill_saved puts into a field, and how a locked vault gets opened for it. */
import { getVaultStatus, isAllowedSecretOrigin, loadVaultEntries, originMatches, type VaultEntry } from '../vault/store';

/** What the vault is needed for, so the password card can say it. */
export type UnlockReason = 'identity' | 'login' | 'personal' | 'setup';

/** Asks the user for the vault password; true once the vault is open. `site`: the page the saved value would go to. */
export type VaultUnlock = (why?: UnlockReason, site?: string) => Promise<boolean>;

const LOCKED_OR_EMPTY = 'The vault is locked or empty. Ask the user to unlock it in Settings.';
/** Thrown by the unlock of a saved login when a change of the task took the question back. */
export class UnlockWithdrawn extends Error {}

const STAYED_LOCKED = 'The vault is locked and the user did not open it. Do not retry; tell the user that the saved login could not be used.';

export interface SavedTarget {
  origin?: string;
  inputType?: string;
}

/**
 * The open vault's entries. A locked vault is opened by the user first, where somebody is there
 * to ask (`unlock`) and the field is on a web page the card can name; read again afterwards, so
 * locking or idle expiry still stops a fill.
 */
export async function openVaultEntries(unlock: VaultUnlock | undefined, target: SavedTarget): Promise<VaultEntry[]> {
  const live = await loadVaultEntries();
  if (live) return live;
  const site = /^https?:\/\//.test(target.origin ?? '') ? target.origin : undefined;
  if (!unlock || !site || (await getVaultStatus().catch(() => 'empty')) !== 'locked') throw new Error(LOCKED_OR_EMPTY);
  if (!(await unlock('login', site))) throw new Error(STAYED_LOCKED);
  const opened = await loadVaultEntries();
  // Locked again right after it was opened: the user's doing, not something to try again.
  if (!opened) throw new Error(STAYED_LOCKED);
  return opened;
}

/**
 * A delegated run's vault entries: only the ones its context was given. The global vault is never
 * read for it and nobody is asked to open it: no entries means locked.
 */
export function contextVaultEntries(vault: readonly VaultEntry[] | undefined): VaultEntry[] {
  if (!vault) throw new Error(LOCKED_OR_EMPTY);
  return [...vault];
}

/** Fields a saved id may go into when no key says which value is meant; a search box or a number field is not one. */
const ID_FIELD_TYPES = new Set(['', 'text', 'email', 'tel']);

/**
 * The entry for this field. With a key: that entry, if it is saved for the field's site. Without
 * one: what is saved for the site and fits the field, a hidden value for a password field and a
 * plain one for a text field. Entries of other sites are never named.
 */
export function pickSavedEntry(entries: readonly VaultEntry[], key: string, target: SavedTarget): VaultEntry {
  const origin = target.origin || '(unknown)';
  const here = entries.filter((e) => originMatches(target.origin ?? '', e.origins));
  if (key) {
    const entry = here.find((e) => e.key === key);
    // Uniform error prevents cross-origin key existence probing.
    if (!entry) throw new Error(`Saved key "${key}" is not available for origin "${origin}".`);
    return entry;
  }
  const password = target.inputType === 'password';
  if (!password && !ID_FIELD_TYPES.has(target.inputType ?? '')) throw new Error('Without a key, fill_saved only fills a text, email or password field. Name the key for this field.');
  // A hidden value this site could not receive anyway is not offered, as in the hint for the site.
  const fits = here.filter((e) => (password ? e.kind === 'secret' && isAllowedSecretOrigin(target.origin ?? '') : e.kind !== 'secret'));
  if (!fits.length) throw new Error(`Nothing is saved for this ${password ? 'password field' : 'field'} on origin "${origin}". If the page needs a login, ask the user with request_user_action.`);
  if (fits.length > 1) {
    const list = fits.map((e) => `${e.key}${e.label && e.label !== e.key ? ` ("${e.label}")` : ''}`).join(', ');
    throw new Error(`Several saved values fit this field; call fill_saved again with one of these keys: ${list}`);
  }
  return fits[0];
}
