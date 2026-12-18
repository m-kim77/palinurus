/**
 * Encrypted local vault for saved secrets (passwords, tokens) and snippets (emails, addresses).
 *
 * - Ciphertext lives in chrome.storage.local under VAULT_KEY (never inside settings or backups).
 * - Encrypted with AES-256-GCM using a key derived from the user's passphrase via PBKDF2-SHA256.
 * - While unlocked, the raw derived AES key is kept only in chrome.storage.session (memory only),
 *   so closing the browser or pressing Lock forgets it immediately.
 */

import { userMaskKeys } from '../mask/user-registry';
import { PERSONAL_META_KEY, personalTextSecrets, personalMeta, type PersonalField, type PersonalMeta } from './personal';

export const VAULT_STORAGE_KEY = 'vault';
export const VAULT_SESSION_KEY = 'vaultSessionKey';
export const VAULT_LAST_ACTIVE_KEY = 'vaultLastActiveAt';
export const VAULT_AUTO_LOCK_KEY = 'vaultAutoLockMinutes';
const VAULT_VERSION = 1;
export const LEGACY_PBKDF2_ITERATIONS = 200_000;
export const PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSPHRASE_LENGTH = 8;
export const DEFAULT_AUTO_LOCK_MINUTES = 30;

export type VaultKind = 'secret' | 'snippet';

export interface VaultEntry {
  key: string;
  label: string;
  value: string;
  kind: VaultKind;
  /** Origins this entry may be filled on (e.g. ["https://example.com"]). */
  origins: string[];
}

export interface EncryptedVaultBlob {
  version: typeof VAULT_VERSION;
  salt: string;
  iv: string;
  ciphertext: string;
  /** PBKDF2-SHA256 iteration count (absent in legacy v1 blobs encrypted with 200,000 iterations). */
  iterations?: number;
}

export type VaultStatus = 'empty' | 'locked' | 'unlocked';

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Shared in-memory set of secret values injected during this panel session (masked across Chat, Automation and MCP). */
export const sessionActiveSecrets = new Set<string>();

export const MIN_SECRET_LENGTH = 3;

/** Expands secret strings with URL-, form-, JSON-, HTML-entity-, whitespace-collapsed, and snapshot-truncated variants so encoded or truncated payloads are masked too. */
export function expandSecretVariants(secrets: Iterable<string>): string[] {
  const out = new Set<string>();
  const add = (v: string) => {
    if (v.length >= MIN_SECRET_LENGTH) out.add(v);
  };
  const addSnapshotForms = (v: string) => {
    add(v);
    // domSnapshot clean(value, max) truncates to (max - 1) + '…' (60 for inputs/names, 50 for hrefs, 40 for options);
    // type action log truncates at 60 + '…'.
    for (const max of [60, 50, 40]) {
      if (v.length > max) add(`${v.slice(0, max - 1)}…`);
    }
    if (v.length > 60) add(`${v.slice(0, 60)}…`);
  };
  const escapeHtmlBasic = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const s of secrets) {
    if (!s || s.length < MIN_SECRET_LENGTH) continue;
    addSnapshotForms(s);
    const collapsed = s.replace(/\s+/g, ' ').trim();
    if (collapsed !== s) addSnapshotForms(collapsed);
    // formatSnapshot replaces double quotes with single quotes inside quoted attributes.
    if (s.includes('"')) addSnapshotForms(s.replace(/"/g, "'"));
    if (collapsed.includes('"')) addSnapshotForms(collapsed.replace(/"/g, "'"));
    const enc = encodeURIComponent(s);
    add(enc);
    add(enc.replace(/%20/g, '+'));
    // RFC 3986 / application/x-www-form-urlencoded also percent-encodes !'()*
    const strict = enc.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    add(strict);
    add(strict.replace(/%20/g, '+'));
    // JSON string-literal escaping (quotes, backslashes, control chars)
    add(JSON.stringify(s).slice(1, -1));
    // HTML entity escaping (text nodes and quoted attributes)
    const htmlBasic = escapeHtmlBasic(s);
    add(htmlBasic);
    const htmlQuot = htmlBasic.replace(/"/g, '&quot;');
    add(htmlQuot);
    add(htmlQuot.replace(/'/g, '&#39;'));
    add(htmlQuot.replace(/'/g, '&#x27;'));
    add(htmlQuot.replace(/'/g, '&apos;'));
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Collects all active secret values (session-wide, per-run, this turn's, and unlocked vault secrets, and the user's "hide from the AI" list) expanded into masking variants. */
export function collectMaskSecrets(ctx: { activeSecrets?: Iterable<string>; turnSecrets?: Iterable<string>; seenSecrets?: Iterable<string>; vault?: readonly VaultEntry[] }, output: 'text' | 'screenshot' = 'text'): string[] {
  const all = new Set<string>(sessionActiveSecrets);
  if (output === 'text') for (const s of personalTextSecrets) all.add(s);
  if (ctx.activeSecrets) for (const s of ctx.activeSecrets) all.add(s);
  if (ctx.turnSecrets) for (const s of ctx.turnSecrets) all.add(s);
  if (ctx.seenSecrets) for (const s of ctx.seenSecrets) all.add(s);
  if (ctx.vault) for (const e of ctx.vault) if (e.kind === 'secret' && e.value) all.add(e.value);
  // The user's own list of values to hide is already expanded, and applies to pictures too.
  const own = userMaskKeys();
  const expanded = expandSecretVariants(all);
  if (!own.length) return expanded;
  return [...new Set([...expanded, ...own])].sort((a, b) => b.length - a.length);
}

/** Normalizes a URL or origin string into canonical scheme://host[:port], or empty string if invalid. */
export function normalizeOrigin(raw: string): string {
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'null') return '';
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
    const u = new URL(withScheme);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname || u.hostname.toLowerCase() === 'null') return '';
    return u.origin.toLowerCase();
  } catch {
    return '';
  }
}

/** Parses newline- or comma-separated origin entries into unique normalized origins. */
export function parseOrigins(raw: string | string[]): string[] {
  const list = Array.isArray(raw) ? raw : raw.split(/[\n,]/);
  const set = new Set<string>();
  for (const item of list) {
    const norm = normalizeOrigin(item);
    if (norm) set.add(norm);
  }
  return [...set];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Returns true when `raw` is an origin allowed for secrets: https://, or http:// on loopback only. */
export function isAllowedSecretOrigin(raw: string): boolean {
  const norm = normalizeOrigin(raw);
  if (!norm) return false;
  try {
    const u = new URL(norm);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
    return false;
  } catch {
    return false;
  }
}

function entrySignature(e: VaultEntry): string {
  return JSON.stringify([e.key, e.kind, e.value, e.origins]);
}

function assertValidVaultEntries(entries: readonly VaultEntry[]): void {
  for (const e of entries) {
    if (e.kind !== 'secret') continue;
    const bad = e.origins.find((o) => !isAllowedSecretOrigin(o));
    if (bad !== undefined) {
      throw new Error(
        `Secret "${e.key}" requires an https:// origin (http:// is only allowed for localhost, 127.0.0.1, or [::1]); rejected "${bad}".`,
      );
    }
  }
}

/** Strict origin comparison: frameOrigin must have an explicit http:// or https:// scheme (rejects opaque "null"). */
export function originMatches(frameOrigin: string | undefined, allowedOrigins: string[]): boolean {
  if (!frameOrigin || !/^https?:\/\//i.test(frameOrigin.trim())) return false;
  const norm = normalizeOrigin(frameOrigin);
  if (!norm || !allowedOrigins.length) return false;
  return allowedOrigins.some((o) => normalizeOrigin(o) === norm);
}

/** Formats a vault key as a valid environment variable name for Playwright export (e.g. naver-pw -> NAVER_PW). */
export function vaultKeyToEnvVar(key: string): string {
  const cleaned = key
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return 'BP_SECRET';
  return /^[0-9]/.test(cleaned) ? `BP_${cleaned}` : cleaned;
}

/** Returns entries allowed on `urlOrOrigin` (metadata only, never values, for model prompts). */
export function vaultHintsForUrl(entries: readonly VaultEntry[] | undefined, urlOrOrigin?: string): string {
  if (!entries?.length || !urlOrOrigin) return '';
  const origin = normalizeOrigin(urlOrOrigin);
  if (!origin) return '';
  const matched = entries.filter((e) => originMatches(origin, e.origins) && (e.kind !== 'secret' || isAllowedSecretOrigin(origin)));
  if (!matched.length) return '';
  const list = matched.map((e) => `${e.key}${e.label && e.label !== e.key ? ` ("${e.label}")` : ''} [${e.kind}]`).join(', ');
  return `Saved values available for this site (use fill_saved {ref, key}; secret values stay hidden from you): ${list}. To log in here, fill the id and the password fields with fill_saved yourself instead of asking the user, and never type a password.`;
}

/** What the model is told while a vault exists but is locked: it cannot see what is saved, only that the user can open it. */
export function lockedVaultHint(): string {
  return "The user's vault of saved logins is locked. If a page needs a login, call fill_saved {ref} on its id field and on its password field (no key needed): the user is asked for the vault password, and what is saved for that site is filled in, hidden from you. Never type a password yourself; if nothing is saved for the site, ask the user with request_user_action.";
}

/**
 * Rewrites {{vault:key}} references in automation cases so secret values never enter the LLM prompt:
 * - secret (or snippet whose origin does not match pageOrigin): instructs the model to call fill_saved
 * - snippet whose origin matches pageOrigin: may inline its value safely
 */
export function rewriteVaultRefsForPrompt(text: string, entries?: readonly VaultEntry[], pageUrl?: string): string {
  const pageOrigin = pageUrl ? normalizeOrigin(pageUrl) : '';
  return text.replace(/\{\{\s*vault:([\w.-]+)\s*\}\}/gi, (_all, key: string) => {
    const entry = entries?.find((e) => e.key === key);
    if (entry?.kind === 'snippet' && pageOrigin && originMatches(pageOrigin, entry.origins)) return entry.value;
    return `(saved ${entry?.kind === 'snippet' ? 'snippet' : 'secret'} "${key}" — call fill_saved with key="${key}")`;
  });
}

async function deriveAesKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations = PBKDF2_ITERATIONS): Promise<CryptoKey> {
  const enc = new TextEncoder().encode(passphrase);
  const baseKey = await crypto.subtle.importKey('raw', enc, 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

async function importRawAesKey(rawB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', fromBase64(rawB64), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

async function exportRawAesKey(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', key);
  return toBase64(new Uint8Array(raw));
}

/**
 * What the ciphertext holds. Identity profiles (src/lib/identity) are stored next to the entries;
 * this module keeps them opaque and only makes sure every write carries them along.
 */
export interface VaultPayload {
  entries: VaultEntry[];
  profiles: unknown[];
  personal: PersonalField[];
}

export async function encryptVaultData(
  entries: VaultEntry[],
  key: CryptoKey,
  saltB64: string,
  iterations = PBKDF2_ITERATIONS,
  profiles: readonly unknown[] = [],
  personal: readonly PersonalField[] = [],
): Promise<EncryptedVaultBlob> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  crypto.getRandomValues(iv);
  // A vault without profiles keeps the original array format, so it stays readable by older builds.
  const plaintext = new TextEncoder().encode(JSON.stringify(personal.length ? { entries, profiles, personal } : profiles.length ? { entries, profiles } : entries));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return {
    version: VAULT_VERSION,
    salt: saltB64,
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(encrypted)),
    iterations,
  };
}

export async function decryptVaultData(blob: EncryptedVaultBlob, key: CryptoKey): Promise<VaultEntry[]> {
  return (await decryptVaultPayload(blob, key)).entries;
}

/** Entries and identity profiles of a blob; reads both the array format and the { entries, profiles } format. */
export async function decryptVaultPayload(blob: EncryptedVaultBlob, key: CryptoKey): Promise<VaultPayload> {
  const iv = fromBase64(blob.iv);
  const data = fromBase64(blob.ciphertext);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(decrypted));
  if (Array.isArray(parsed)) return { entries: validEntries(parsed), profiles: [], personal: [] };
  if (!parsed || typeof parsed !== 'object') return { entries: [], profiles: [], personal: [] };
  const obj = parsed as { entries?: unknown; profiles?: unknown; personal?: unknown };
  return {
    entries: Array.isArray(obj.entries) ? validEntries(obj.entries) : [],
    personal: Array.isArray(obj.personal) ? obj.personal : [],
    profiles: Array.isArray(obj.profiles) ? obj.profiles : [],
  };
}

function validEntries(list: unknown[]): VaultEntry[] {
  return (list as any[]).filter(
    (e): e is VaultEntry =>
      !!e &&
      typeof e === 'object' &&
      typeof e.key === 'string' &&
      typeof e.value === 'string' &&
      (e.kind === 'secret' || e.kind === 'snippet') &&
      Array.isArray(e.origins),
  );
}

async function readBlob(): Promise<EncryptedVaultBlob | null> {
  const r = await chrome.storage.local.get(VAULT_STORAGE_KEY);
  const b = r[VAULT_STORAGE_KEY] as EncryptedVaultBlob | undefined;
  if (!b || typeof b !== 'object' || b.version !== VAULT_VERSION || typeof b.salt !== 'string' || typeof b.iv !== 'string' || typeof b.ciphertext !== 'string') {
    return null;
  }
  return b;
}

async function readSessionKey(): Promise<string | null> {
  const r = await chrome.storage.session.get(VAULT_SESSION_KEY).catch(() => ({} as Record<string, unknown>));
  const raw = r[VAULT_SESSION_KEY];
  return typeof raw === 'string' && raw ? raw : null;
}

async function readLastActiveAt(): Promise<number | null> {
  const r = await chrome.storage.session.get(VAULT_LAST_ACTIVE_KEY).catch(() => ({} as Record<string, unknown>));
  const raw = r[VAULT_LAST_ACTIVE_KEY];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

export async function touchVaultActivity(now = Date.now()): Promise<void> {
  await chrome.storage.session.set({ [VAULT_LAST_ACTIVE_KEY]: now }).catch(() => {});
}

/** Auto-lock idle timeout in minutes (0 = disabled; default 30 minutes). */
export async function getVaultAutoLockMinutes(): Promise<number> {
  const r = await chrome.storage.local.get(VAULT_AUTO_LOCK_KEY).catch(() => ({} as Record<string, unknown>));
  const raw = r[VAULT_AUTO_LOCK_KEY];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  return DEFAULT_AUTO_LOCK_MINUTES;
}

export async function setVaultAutoLockMinutes(minutes: number): Promise<void> {
  const clamped = Number.isFinite(minutes) && minutes >= 0 ? Math.min(24 * 60, Math.round(minutes)) : DEFAULT_AUTO_LOCK_MINUTES;
  await chrome.storage.local.set({ [VAULT_AUTO_LOCK_KEY]: clamped });
}

async function expireIfIdle(now = Date.now()): Promise<boolean> {
  const mins = await getVaultAutoLockMinutes();
  if (mins <= 0) return false;
  const last = await readLastActiveAt();
  if (last != null && now - last >= mins * 60_000) {
    await lockVault();
    return true;
  }
  return false;
}

export async function getVaultStatus(now = Date.now()): Promise<VaultStatus> {
  const blob = await readBlob();
  if (!blob) return 'empty';
  const sessionKey = await readSessionKey();
  if (!sessionKey) return 'locked';
  if (await expireIfIdle(now)) return 'locked';
  return 'unlocked';
}

export async function setupVault(passphrase: string, now = Date.now()): Promise<void> {
  return withVaultLock(() => createVault(passphrase, now));
}

async function createVault(passphrase: string, now: number): Promise<void> {
  if (!passphrase || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  const salt = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(salt);
  const saltB64 = toBase64(salt);
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
  const blob = await encryptVaultData([], key, saltB64, PBKDF2_ITERATIONS);
  if (await readBlob()) throw new Error('Vault already exists.');
  await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: blob, [PERSONAL_META_KEY]: [] });
  await chrome.storage.session.set({
    [VAULT_SESSION_KEY]: await exportRawAesKey(key),
    [VAULT_LAST_ACTIVE_KEY]: now,
  });
}

export async function unlockVault(passphrase: string, now = Date.now()): Promise<VaultEntry[]> {
  const blob = await readBlob();
  if (!blob) throw new Error('Vault has not been set up yet.');
  const usedIterations =
    typeof blob.iterations === 'number' && Number.isFinite(blob.iterations) && blob.iterations >= 100_000
      ? Math.trunc(blob.iterations)
      : LEGACY_PBKDF2_ITERATIONS;
  let key = await deriveAesKey(passphrase, fromBase64(blob.salt), usedIterations);
  let entries: VaultEntry[];
  try {
    entries = await decryptVaultData(blob, key);
  } catch {
    throw new Error('Incorrect passphrase.');
  }
  // Transparently upgrade legacy blobs (< 600,000 PBKDF2 iterations) with a fresh salt and stronger KDF.
  if (usedIterations < PBKDF2_ITERATIONS) {
    const newSalt = new Uint8Array(new ArrayBuffer(16));
    crypto.getRandomValues(newSalt);
    const newSaltB64 = toBase64(newSalt);
    const oldKey = key;
    key = await deriveAesKey(passphrase, newSalt, PBKDF2_ITERATIONS);
    const { profiles, personal } = await decryptVaultPayload(blob, oldKey);
    const upgraded = await encryptVaultData(entries, key, newSaltB64, PBKDF2_ITERATIONS, profiles, personal);
    await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: upgraded });
  }
  await chrome.storage.session.set({
    [VAULT_SESSION_KEY]: await exportRawAesKey(key),
    [VAULT_LAST_ACTIVE_KEY]: now,
  });
  return entries;
}

export async function lockVault(): Promise<void> {
  await chrome.storage.session.remove(VAULT_SESSION_KEY).catch(() => {});
  await chrome.storage.session.remove(VAULT_LAST_ACTIVE_KEY).catch(() => {});
}

export async function resetVault(): Promise<void> {
  await chrome.storage.local.remove(VAULT_STORAGE_KEY);
  await chrome.storage.local.remove(PERSONAL_META_KEY);
  await lockVault();
}

export async function loadVaultEntries(now = Date.now(), opts?: { touch?: boolean }): Promise<VaultEntry[] | null> {
  const blob = await readBlob();
  if (!blob) return null;
  const rawKey = await readSessionKey();
  if (!rawKey) return null;
  if (await expireIfIdle(now)) return null;
  try {
    const key = await importRawAesKey(rawKey);
    const entries = await decryptVaultData(blob, key);
    if (opts?.touch) await touchVaultActivity(now);
    return entries;
  } catch {
    await lockVault();
    return null;
  }
}

const VAULT_LOCK_NAME = 'palinurus:vault';

let vaultWriteQueue: Promise<void> = Promise.resolve();
function withVaultLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request(VAULT_LOCK_NAME, () => fn());
  }
  const next = vaultWriteQueue.then(fn, fn);
  vaultWriteQueue = next.then(
    () => {},
    () => {},
  );
  return next;
}

export async function saveVaultEntries(entries: VaultEntry[], now = Date.now()): Promise<void> {
  assertValidVaultEntries(entries);
  return withVaultLock(async () => {
    const blob = await readBlob();
    if (!blob) throw new Error('Vault has not been set up yet.');
    const rawKey = await readSessionKey();
    if (!rawKey) throw new Error('Vault is locked.');
    if (await expireIfIdle(now)) throw new Error('Vault is locked.');
    const key = await importRawAesKey(rawKey);
    const { profiles, personal } = await decryptVaultPayload(blob, key);
    const next = await encryptVaultData(entries, key, blob.salt, blob.iterations ?? PBKDF2_ITERATIONS, profiles, personal);
    await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: next });
    await touchVaultActivity(now);
  });
}

/** Re-reads the latest vault entries, applies `updater`, and saves under a cross-window lock. */
export async function updateVaultEntries(
  updater: (entries: VaultEntry[]) => VaultEntry[],
  now = Date.now(),
): Promise<VaultEntry[]> {
  return withVaultLock(async () => {
    const blob = await readBlob();
    if (!blob) throw new Error('Vault has not been set up yet.');
    const rawKey = await readSessionKey();
    if (!rawKey) throw new Error('Vault is locked.');
    if (await expireIfIdle(now)) throw new Error('Vault is locked.');
    const key = await importRawAesKey(rawKey);
    let current: VaultEntry[];
    let profiles: unknown[];
    let personal: PersonalField[];
    try {
      ({ entries: current, profiles, personal } = await decryptVaultPayload(blob, key));
    } catch {
      await lockVault();
      throw new Error('Vault is locked.');
    }
    const next = updater(current);
    // Only new or changed entries are checked: an older http secret already stored (refused at
    // fill time anyway) must not block adding or removing other entries.
    const unchanged = new Set(current.map(entrySignature));
    assertValidVaultEntries(next.filter((e) => !unchanged.has(entrySignature(e))));
    const encrypted = await encryptVaultData(next, key, blob.salt, blob.iterations ?? PBKDF2_ITERATIONS, profiles, personal);
    await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: encrypted });
    await touchVaultActivity(now);
    return next;
  });
}

/** The unlocked vault's identity profiles as stored (unchecked), or null when the vault is locked or absent. */
export async function loadVaultProfiles(now = Date.now(), opts?: { touch?: boolean }): Promise<unknown[] | null> {
  const blob = await readBlob();
  if (!blob) return null;
  const rawKey = await readSessionKey();
  if (!rawKey) return null;
  if (await expireIfIdle(now)) return null;
  try {
    const { profiles } = await decryptVaultPayload(blob, await importRawAesKey(rawKey));
    if (opts?.touch) await touchVaultActivity(now);
    return profiles;
  } catch {
    await lockVault();
    return null;
  }
}

/** Re-reads the latest identity profiles, applies `updater`, and saves under the same lock as the entries. */
export async function updateVaultProfiles(updater: (profiles: unknown[]) => unknown[], now = Date.now()): Promise<unknown[]> {
  return withVaultLock(async () => {
    const blob = await readBlob();
    if (!blob) throw new Error('Vault has not been set up yet.');
    const rawKey = await readSessionKey();
    if (!rawKey) throw new Error('Vault is locked.');
    if (await expireIfIdle(now)) throw new Error('Vault is locked.');
    const key = await importRawAesKey(rawKey);
    let payload: VaultPayload;
    try {
      payload = await decryptVaultPayload(blob, key);
    } catch {
      await lockVault();
      throw new Error('Vault is locked.');
    }
    const next = updater(payload.profiles);
    const encrypted = await encryptVaultData(payload.entries, key, blob.salt, blob.iterations ?? PBKDF2_ITERATIONS, next, payload.personal);
    await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: encrypted });
    await touchVaultActivity(now);
    return next;
  });
}

/** The locked-vault list is never used as a source of values or permissions. */
export async function listPersonalMetadata(): Promise<PersonalMeta[]> {
  if (await getVaultStatus() === 'empty') return [];
  const raw = (await chrome.storage.local.get(PERSONAL_META_KEY))[PERSONAL_META_KEY];
  return Array.isArray(raw) ? raw.map(personalMeta) : [];
}

export async function loadPersonalFields(): Promise<PersonalField[] | null> {
  const blob = await readBlob();
  const raw = await readSessionKey();
  if (!blob || !raw || await expireIfIdle()) return null;
  return (await decryptVaultPayload(blob, await importRawAesKey(raw))).personal;
}

export async function updatePersonalFields(update: (fields: PersonalField[]) => PersonalField[]): Promise<PersonalField[]> {
  return withVaultLock(async () => {
    const blob = await readBlob();
    const raw = await readSessionKey();
    if (!blob || !raw || await expireIfIdle()) throw new Error('Vault is locked.');
    const key = await importRawAesKey(raw);
    const { entries, profiles, personal } = await decryptVaultPayload(blob, key);
    const next = update(personal);
    const ciphertext = await encryptVaultData(entries, key, blob.salt, blob.iterations, profiles, next);
    await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: ciphertext, [PERSONAL_META_KEY]: next.map(personalMeta) });
    await touchVaultActivity();
    return next;
  });
}
