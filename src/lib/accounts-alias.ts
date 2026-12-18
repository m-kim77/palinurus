// Suggests accounts from shell alias lines such as `codex2 = CODEX_HOME="$HOME/.codex-second" codex`.
// It only reads text the user pastes or the helper sends; nothing here adds an account.
import { ACCOUNT_CLIS, MAX_ACCOUNT_NAME, checkEnvOverride, isHomeChildName, normalizeAccount, type Account, type AccountCli, type AccountEnvName } from './accounts';

export interface SuggestedEnv {
  name: AccountEnvName;
  /** An absolute value, or what follows the home folder when `homeRelative` is set (".codex-second"). */
  value: string;
  homeRelative: boolean;
}

export interface AccountSuggestion {
  /** The alias name, shown as the account's name. */
  alias: string;
  cli: AccountCli;
  env: SuggestedEnv[];
  /** 1-based line in the text that was read. */
  line: number;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const ALIAS_LINE = /^(?:alias\s+)?([A-Za-z0-9_.-]+)\s*=\s*(.+)$/;
const PATH_NAMES: readonly string[] = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME'];
const HOME_PREFIX = /^(?:~|\$HOME|\$\{HOME\})\//;
const UNSAFE_UNQUOTED = /[;|&<>()`]/;

/** Shell words of one command, quotes removed; undefined when the line does anything beyond plain words (pipes, substitution, unclosed quotes). */
function shellWords(text: string): string[] | undefined {
  const words: string[] = [];
  let current: string | undefined;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else current += c;
    } else if (quote === '"') {
      if (c === '`' || (c === '$' && text[i + 1] === '(')) return undefined;
      if (c === '\\' && '"\\$`'.includes(text[i + 1] ?? '')) current += text[++i];
      else if (c === '"') quote = undefined;
      else current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      current ??= '';
    } else if (/\s/.test(c)) {
      if (current !== undefined) words.push(current);
      current = undefined;
    } else if (UNSAFE_UNQUOTED.test(c)) {
      return undefined;
    } else if (c === '\\') {
      current = (current ?? '') + (text[++i] ?? '');
    } else {
      current = (current ?? '') + c;
    }
  }
  if (quote) return undefined;
  if (current !== undefined) words.push(current);
  return words;
}

/** The words of the alias body; a body in one pair of quotes (`alias x='A=1 codex'`) is read once more. */
function bodyWords(body: string): string[] | undefined {
  const words = shellWords(body.trim());
  if (words?.length === 1 && /^["']/.test(body.trim())) return shellWords(words[0]);
  return words;
}

function suggestedEnv(name: string, raw: string): SuggestedEnv | undefined {
  const homeRelative = HOME_PREFIX.test(raw);
  const value = homeRelative ? raw.replace(HOME_PREFIX, '') : raw;
  if (/[$`]/.test(value) || (!homeRelative && value.startsWith('~'))) return undefined;
  // A home-relative value must be one folder name directly under the home (`~/name`, `~/.name`); anything else is checked as it is.
  if (homeRelative && !PATH_NAMES.includes(name)) return undefined;
  const ok = homeRelative ? isHomeChildName(value) : checkEnvOverride(name, value).ok;
  return ok ? { name: name as AccountEnvName, value, homeRelative } : undefined;
}

function suggestLine(text: string, line: number): AccountSuggestion | undefined {
  const m = ALIAS_LINE.exec(text.trim());
  if (!m || m[1].length > MAX_ACCOUNT_NAME) return undefined;
  const words = bodyWords(m[2]);
  if (!words) return undefined;
  const assignments = words.slice(0, -1).map((w) => ASSIGNMENT.exec(w));
  const cli = words[words.length - 1] as AccountCli;
  // Anything else in the line (another command, arguments, a variable that is not allowed) means the alias is not just an account.
  if (!assignments.length || !ACCOUNT_CLIS.includes(cli) || assignments.some((a) => !a)) return undefined;
  const env = assignments.map((a) => suggestedEnv(a![1], a![2]));
  if (env.some((e) => !e) || new Set(env.map((e) => e!.name)).size !== env.length) return undefined;
  return { alias: m[1], cli, env: env as SuggestedEnv[], line };
}

/** Accounts the text suggests, in line order. A line is skipped whole when anything in it is not allowed; an alias name counts once. */
export function suggestAccounts(text: string): AccountSuggestion[] {
  const seen = new Set<string>();
  return text.split(/\r?\n/).flatMap((raw, i) => {
    if (raw.trimStart().startsWith('#')) return [];
    const s = suggestLine(raw, i + 1);
    if (!s || seen.has(s.alias)) return [];
    seen.add(s.alias);
    return [s];
  });
}

/** The account a confirmed suggestion makes, with `home` (the helper's home folder) filling the home-relative values; undefined when a value cannot be made valid. */
export function accountFromSuggestion(s: AccountSuggestion, id: string, home?: string): Account | undefined {
  const base = home?.replace(/[\\/]+$/, '');
  const env: Record<string, string> = {};
  for (const e of s.env) {
    if (e.homeRelative && !base) return undefined;
    env[e.name] = e.homeRelative ? `${base}/${e.value}` : e.value;
  }
  return normalizeAccount({ id, cli: s.cli, name: s.alias, env });
}
