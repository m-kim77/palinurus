/**
 * A login (id + password) kept as two ordinary vault entries, `<site>_id` and `<site>_pw`, so
 * fill_saved and {{vault:key}} keep working on them one field at a time.
 */
import { isAllowedSecretOrigin, MIN_SECRET_LENGTH, type VaultEntry } from './store';

export interface SavedLogin {
  /** Key prefix: the entries are `${base}_id` and `${base}_pw`. */
  base: string;
  /** The user's name for it. Shown to the AI as part of the entry labels. */
  name: string;
  id: string;
  password: string;
  origins: string[];
}

const ID_KEY = '_id';
const PW_KEY = '_pw';
const ID_LABEL = ' 아이디';
const PW_LABEL = ' 비밀번호';
/** Second-level labels that are not a site's own name: example.co.kr, hometax.go.kr. */
const GENERIC_SECOND_LEVEL = new Set(['co', 'go', 'or', 'ne', 'ac', 're', 'pe', 'com', 'net', 'org', 'gov', 'edu']);

function siteName(origin: string): string {
  let host = '';
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return 'site';
  }
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site';
  const parts = host.replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? 'site';
  const named = parts.length >= 3 && GENERIC_SECOND_LEVEL.has(parts[parts.length - 2]) ? parts[parts.length - 3] : parts[parts.length - 2];
  return named.replace(/[^a-z0-9-]/g, '') || 'site';
}

/** A key prefix for a new login on `origin` that no stored key uses yet: naver, naver2, … */
export function loginKeyBase(origin: string, takenKeys: readonly string[]): string {
  const name = siteName(origin);
  const taken = new Set(takenKeys);
  const free = (base: string) => !taken.has(base + ID_KEY) && !taken.has(base + PW_KEY);
  for (let n = 1; ; n++) {
    const base = n === 1 ? name : `${name}${n}`;
    if (free(base)) return base;
  }
}

export function loginEntries(login: SavedLogin): [VaultEntry, VaultEntry] {
  const name = login.name.trim();
  return [
    { key: login.base + ID_KEY, label: name + ID_LABEL, value: login.id, kind: 'snippet', origins: login.origins },
    { key: login.base + PW_KEY, label: name + PW_LABEL, value: login.password, kind: 'secret', origins: login.origins },
  ];
}

/** Stored entries as logins (an `_id` entry with its hidden `_pw` partner) and everything else. */
export function groupLogins(entries: readonly VaultEntry[]): { logins: SavedLogin[]; singles: VaultEntry[] } {
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const paired = new Set<string>();
  const logins: SavedLogin[] = [];
  for (const id of entries) {
    if (!id.key.endsWith(ID_KEY) || id.kind !== 'snippet') continue;
    const base = id.key.slice(0, -ID_KEY.length);
    const pw = byKey.get(base + PW_KEY);
    if (!base || !pw || pw.kind !== 'secret') continue;
    paired.add(id.key).add(pw.key);
    const name = id.label.endsWith(ID_LABEL) ? id.label.slice(0, -ID_LABEL.length) : id.label;
    logins.push({ base, name, id: id.value, password: pw.value, origins: pw.origins });
  }
  return { logins, singles: entries.filter((e) => !paired.has(e.key)) };
}

export type LoginError = 'name' | 'id' | 'password' | 'origins' | 'insecure' | 'name-shows-id';

/** What is wrong with the login, or undefined when it can be saved. */
export function loginError(login: SavedLogin): LoginError | undefined {
  const name = login.name.trim();
  if (!name) return 'name';
  if (!login.id.trim()) return 'id';
  if (login.password.length < MIN_SECRET_LENGTH) return 'password';
  if (!login.origins.length) return 'origins';
  if (login.origins.some((o) => !isAllowedSecretOrigin(o))) return 'insecure';
  if (name.toLowerCase().includes(login.id.trim().toLowerCase())) return 'name-shows-id';
  return undefined;
}

/** Whether `key` is the ID half of a saved login (an `_id` entry whose `_pw` partner is stored). */
export function isLoginId(key: string, entries: readonly Pick<VaultEntry, 'key'>[]): boolean {
  if (!key.endsWith(ID_KEY)) return false;
  const partner = key.slice(0, -ID_KEY.length) + PW_KEY;
  return entries.some((e) => e.key === partner);
}

/** The IDs of the saved logins among `entries`. */
export function loginIdValues(entries: readonly VaultEntry[]): string[] {
  return entries.filter((e) => isLoginId(e.key, entries) && e.value).map((e) => e.value);
}
