// Accounts: a CLI plus the environment overrides that make it use another login folder.
// Pure and without settings imports, so the settings store, the menu and the helper messages share it.

/** The CLIs an account can be made for: the helper's adapter ids (helper/adapter). */
export const ACCOUNT_CLIS = ['codex', 'claude', 'agy', 'opencode'] as const;
export type AccountCli = (typeof ACCOUNT_CLIS)[number];

/** The only variables an account may set. PATH, LD_PRELOAD and the like are never accepted. */
export const ACCOUNT_ENV_NAMES = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'] as const;
export type AccountEnvName = (typeof ACCOUNT_ENV_NAMES)[number];

/** The variables whose value is a folder; the others are flags. */
const PATH_ENV_NAMES: readonly AccountEnvName[] = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME'];
const FLAG_VALUE = '1';

/** The most tabs one account keeps open (a UI rule; the helper has its own total cap). */
export const MAX_TABS_PER_ACCOUNT = 5;
export const MAX_ACCOUNT_NAME = 40;
/** Stored accounts at most; more in a file are left out. */
export const MAX_ACCOUNTS = 32;
/** A path value at most, in UTF-8 bytes. */
export const MAX_PATH_BYTES = 1024;

const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
/** Control and format characters (bidi marks, zero-width, line and paragraph separators) and lone surrogates. */
const UNSAFE_CHAR = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

export type AccountEnv = Partial<Record<AccountEnvName, string>>;

export interface Account {
  id: string;
  cli: AccountCli;
  name: string;
  env: AccountEnv;
}

/** What starts a new empty panel: a saved model connection or an account. Only ids are stored. */
export interface StartWith {
  kind: 'connection' | 'account';
  id: string;
}

export type EnvRefusal = 'not-allowed' | 'not-absolute' | 'dot-dot' | 'bad-character' | 'too-long' | 'bad-flag' | 'not-home-child';

export type EnvCheck = { ok: true; value: string } | { ok: false; reason: EnvRefusal };

const isEnvName = (name: string): name is AccountEnvName => (ACCOUNT_ENV_NAMES as readonly string[]).includes(name);
const isPathEnv = (name: AccountEnvName) => PATH_ENV_NAMES.includes(name);
const isCli = (v: unknown): v is AccountCli => (ACCOUNT_CLIS as readonly unknown[]).includes(v);

/** The panel cannot know the home folder: only the shape is checked (see isHomeChildShape). The helper checks the real home again at start. */
function pathShape(value: string): EnvRefusal | undefined {
  if (!value || UNSAFE_CHAR.test(value) || /\s$/.test(value)) return 'bad-character';
  if (new TextEncoder().encode(value).length > MAX_PATH_BYTES) return 'too-long';
  const posix = value.startsWith('/') && !value.startsWith('//');
  const windows = /^[A-Za-z]:[\\/]/.test(value);
  if (!posix && !windows) return 'not-absolute';
  if (value.split(/[\\/]/).includes('..')) return 'dot-dot';
  // A bare root is not "under the home".
  if (value.replace(/^[A-Za-z]:/, '').replace(/[\\/]+/g, '') === '') return 'not-absolute';
  return isHomeChildShape(value) ? undefined : 'not-home-child';
}

/** A folder name directly under the home: `name` or `.name`, one segment, never `.` or `..`. */
export function isHomeChildName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name) && !UNSAFE_CHAR.test(name);
}

/**
 * The folder rule: an account folder is a direct child of the home (`~/name` or `~/.name`), never a deeper path.
 * The panel does not know the home, so it checks the usual shapes (`/Users/me/name`, `/home/me/name`, `/root/name`,
 * `C:\Users\me\name`); the helper checks the real home again at start.
 */
function isHomeChildShape(value: string): boolean {
  const parts = value.replace(/^[A-Za-z]:/, '').split(/[\\/]+/).filter(Boolean);
  const [root, user] = parts;
  const homeDepth = root === 'root' ? 1 : root === 'Users' || root === 'home' ? 2 : -1;
  return homeDepth > 0 && user !== undefined && parts.length === homeDepth + 1 && isHomeChildName(parts[homeDepth]);
}

/** One override as the user typed it, kept only when the name is allowed and the value has the right shape. */
export function checkEnvOverride(name: string, value: string): EnvCheck {
  if (!isEnvName(name)) return { ok: false, reason: 'not-allowed' };
  if (!isPathEnv(name)) return value === FLAG_VALUE ? { ok: true, value } : { ok: false, reason: 'bad-flag' };
  const refusal = pathShape(value);
  return refusal ? { ok: false, reason: refusal } : { ok: true, value };
}

/** An override list as the helper gets it: `underHome` values are checked again there against the real home folder. */
export interface HelperEnvOverride {
  name: AccountEnvName;
  value: string;
  underHome: boolean;
}

/** Throws when any override is refused: an account is never started with only some of its overrides, and an Account is not trusted to have been normalized. */
export function envForHelper(account: Pick<Account, 'env'>): HelperEnvOverride[] {
  const entries = Object.entries(account.env as Record<string, unknown>);
  for (const [name, value] of entries) {
    const check = typeof value === 'string' ? checkEnvOverride(name, value) : ({ ok: false, reason: 'bad-flag' } as const);
    if (!check.ok) throw new Error(`Account override ${name} refused: ${check.reason}`);
  }
  return ACCOUNT_ENV_NAMES.flatMap((name) => {
    const value = account.env[name];
    return value === undefined ? [] : [{ name, value, underHome: isPathEnv(name) }];
  });
}

/** True while the account may open another tab. */
export function canOpenAccountTab(openTabs: number): boolean {
  return openTabs < MAX_TABS_PER_ACCOUNT;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The env of a stored account, or undefined when anything in it is refused.
 * A refused entry is not dropped alone: the account would then run on the default login and look like another one.
 */
function normalizeEnv(v: unknown): AccountEnv | undefined {
  if (!isObj(v)) return undefined;
  const env: AccountEnv = {};
  for (const [name, value] of Object.entries(v)) {
    if (typeof value !== 'string') return undefined;
    const check = checkEnvOverride(name, value);
    if (!check.ok) return undefined;
    env[name as AccountEnvName] = check.value;
  }
  return env;
}

export function normalizeAccount(v: unknown): Account | undefined {
  if (!isObj(v)) return undefined;
  const rawName = typeof v.name === 'string' ? v.name : '';
  const name = rawName.trim();
  const env = normalizeEnv(v.env);
  if (typeof v.id !== 'string' || !ID_SHAPE.test(v.id) || !isCli(v.cli) || !env) return undefined;
  if (!name || [...name].length > MAX_ACCOUNT_NAME || UNSAFE_CHAR.test(rawName)) return undefined;
  return { id: v.id, cli: v.cli, name, env };
}

/** The accounts from storage: refused ones are left out, an id counts once, and only the first MAX_ACCOUNTS stay. undefined when it is not a list. */
export function normalizeAccounts(v: unknown): Account[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  return v
    .map(normalizeAccount)
    .filter((a): a is Account => !!a && !seen.has(a.id) && !!seen.add(a.id))
    .slice(0, MAX_ACCOUNTS);
}

export function normalizeStartWith(v: unknown): StartWith | undefined {
  if (!isObj(v) || (v.kind !== 'connection' && v.kind !== 'account')) return undefined;
  const id = typeof v.id === 'string' ? v.id.trim() : '';
  return id ? { kind: v.kind, id } : undefined;
}

/** Where a new empty panel starts. A chosen target that is gone is reported, never replaced by another one. */
export type StartChoice =
  | { state: 'none'; suggest?: StartWith }
  | { state: 'ready'; target: StartWith }
  | { state: 'missing'; target: StartWith };

export interface StartSources {
  startWith?: StartWith;
  accounts?: readonly Pick<Account, 'id'>[];
  providerIds: readonly string[];
  /** The last connection used directly: suggested to people who have not chosen yet. */
  activeProviderId?: string;
}

export function startChoice(s: StartSources): StartChoice {
  const target = s.startWith;
  if (!target) {
    const suggest = s.activeProviderId && s.providerIds.includes(s.activeProviderId) ? s.activeProviderId : s.providerIds[0];
    return suggest ? { state: 'none', suggest: { kind: 'connection', id: suggest } } : { state: 'none' };
  }
  const ids = target.kind === 'account' ? (s.accounts ?? []).map((a) => a.id) : s.providerIds;
  return ids.includes(target.id) ? { state: 'ready', target } : { state: 'missing', target };
}
