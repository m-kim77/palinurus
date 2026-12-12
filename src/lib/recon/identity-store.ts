/**
 * Identities the user captured for the two-account comparison. Kept in chrome.storage.session
 * only: in memory, never written to disk, gone when the browser closes, readable only by the
 * extension's own pages (the service worker sets TRUSTED_CONTEXTS), and never part of settings or
 * a backup export. The model only ever gets their names.
 */
import { IDENTITY_LIMITS, identityNameError, type Identity, type IdentityCookie } from './identity';

export const IDENTITY_STORAGE_KEY = 'reconIdentities';

const isText = (v: unknown): v is string => typeof v === 'string';

function validCookie(v: unknown): v is IdentityCookie {
  const c = v as IdentityCookie;
  return !!c && isText(c.name) && isText(c.value) && isText(c.domain) && isText(c.path) && typeof c.secure === 'boolean';
}

function validIdentity(v: unknown): v is Identity {
  const i = v as Identity;
  return !!i && isText(i.name) && isText(i.site) && typeof i.capturedAt === 'number' && Array.isArray(i.cookies) && i.cookies.every(validCookie) && (i.authorization === undefined || isText(i.authorization)) && (i.authorizationOrigin === undefined || isText(i.authorizationOrigin));
}

export async function listIdentities(): Promise<Identity[]> {
  const stored = (await chrome.storage.session.get(IDENTITY_STORAGE_KEY))[IDENTITY_STORAGE_KEY];
  return Array.isArray(stored) ? stored.filter(validIdentity) : [];
}

/** Saves a new identity; returns why not, or undefined when saved. */
export async function saveIdentity(identity: Identity): Promise<string | undefined> {
  const all = await listIdentities();
  const bad = identityNameError(identity.name, all);
  if (bad) return bad;
  if (all.length >= IDENTITY_LIMITS.max) return `At most ${IDENTITY_LIMITS.max} identities can be kept; delete one first.`;
  await chrome.storage.session.set({ [IDENTITY_STORAGE_KEY]: [...all, { ...identity, name: identity.name.trim() }] });
  return undefined;
}

export async function deleteIdentity(name: string): Promise<void> {
  const all = await listIdentities();
  await chrome.storage.session.set({ [IDENTITY_STORAGE_KEY]: all.filter((i) => i.name !== name) });
}
