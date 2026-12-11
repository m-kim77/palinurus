/** Reading and writing identity profiles in the encrypted vault. */
import { getVaultStatus, loadVaultProfiles, updateVaultProfiles } from '../vault/store';
import { identityHints, profileError, sanitizeProfile, sanitizeProfiles, withDefault, withGrant, withoutGrant, type IdentityHint, type IdentityProfile } from './profile';

/** The unlocked vault's profiles, or null when the vault is locked or has not been set up. */
export async function loadIdentityProfiles(now = Date.now(), opts?: { touch?: boolean }): Promise<IdentityProfile[] | null> {
  const raw = await loadVaultProfiles(now, opts);
  return raw ? sanitizeProfiles(raw) : null;
}

/**
 * What the model is told about the stored profiles: their labels. A locked vault gives one entry
 * without a label, so fill_identity is still offered and the user is asked for the password then.
 */
export async function loadIdentityHints(): Promise<IdentityHint[]> {
  const profiles = await loadIdentityProfiles().catch(() => null);
  if (profiles) return identityHints(profiles);
  return (await getVaultStatus().catch(() => 'empty')) === 'locked' ? [{ label: '', locked: true }] : [];
}

async function update(updater: (profiles: IdentityProfile[]) => IdentityProfile[]): Promise<IdentityProfile[]> {
  // Items this build cannot read (written by a newer one, say) are carried along untouched, never dropped by a save.
  return sanitizeProfiles(await updateVaultProfiles((raw) => [...updater(sanitizeProfiles(raw)), ...raw.filter((item) => !sanitizeProfile(item))]));
}

/** Adds the profile, or replaces the stored one with the same id. Throws when it is not valid. */
export async function saveIdentityProfile(profile: IdentityProfile): Promise<IdentityProfile[]> {
  return update((current) => {
    const why = profileError(profile, current);
    if (why) throw new Error(why);
    // Whether it is the default is set only through setDefaultIdentityProfile, so a save can never make a second one.
    const { isDefault: _ignored, ...saved } = profile;
    return current.some((p) => p.id === saved.id) ? current.map((p) => (p.id === saved.id ? { ...saved, ...(p.isDefault ? { isDefault: true } : {}) } : p)) : [...current, saved];
  });
}

/** Makes this profile the default; null clears it. */
export async function setDefaultIdentityProfile(id: string | null): Promise<IdentityProfile[]> {
  return update((current) => withDefault(current, id));
}

export async function deleteIdentityProfile(id: string): Promise<IdentityProfile[]> {
  return update((current) => current.filter((p) => p.id !== id));
}

export async function grantAutoFill(profileId: string, origin: string, hash: string): Promise<IdentityProfile[]> {
  return update((current) => withGrant(current, profileId, origin, hash));
}

export async function revokeAutoFill(profileId: string, origin: string): Promise<IdentityProfile[]> {
  return update((current) => withoutGrant(current, profileId, origin));
}
