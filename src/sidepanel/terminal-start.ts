// What every CLI `start` carries about accounts and thinking depth (ws4-plan C3, C6). Pure.
import { envForHelper, type Account, type AccountCli, type AccountEnvName } from '../lib/accounts';
import { MAX_ACCOUNT_FOLDERS, effortAllowed, type EffortLevel } from '../lib/native/protocol';

/** The variables each CLI honours: the helper refuses the others for that CLI (helper/adapter/profileenv.go). */
const CLI_ENV_NAMES: Readonly<Record<AccountCli, readonly AccountEnvName[]>> = {
  codex: ['CODEX_HOME'],
  claude: ['CLAUDE_CONFIG_DIR'],
  agy: ['HOME', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'],
  opencode: [],
};

export interface StartExtras {
  /** The folders of every saved account, whichever account this start is for; the helper denies them in the session's plan. */
  account_folders: string[];
  /** Only for a saved account that has overrides. */
  profile_env?: Partial<Record<AccountEnvName, string>>;
  effort?: EffortLevel;
}

export interface StartExtrasInput {
  agent: string;
  /** The account this start is for; undefined for the CLI's own login. */
  account?: Pick<Account, 'cli' | 'env' | 'name'>;
  accounts: readonly Pick<Account, 'env'>[];
  effort?: string;
}

/** The folder values of all saved accounts (each once), at most MAX_ACCOUNT_FOLDERS. Accounts that cannot be sent are left out; their own start is refused. */
export function accountFolders(accounts: readonly Pick<Account, 'env'>[]): string[] {
  const folders = accounts.flatMap((a) => {
    try {
      return envForHelper(a).filter((o) => o.underHome).map((o) => o.value);
    } catch {
      return [];
    }
  });
  return [...new Set(folders)].slice(0, MAX_ACCOUNT_FOLDERS);
}

/**
 * The account part of a start. Throws when the account cannot be started as saved (an override this CLI does not honour,
 * or a refused value): an account is never started with only some of its overrides, because it would then run on another login.
 */
export function profileEnvFor(agent: string, account: Pick<Account, 'cli' | 'env' | 'name'>): StartExtras['profile_env'] {
  const overrides = envForHelper(account);
  if (overrides.length === 0) return undefined;
  const honoured = (CLI_ENV_NAMES[agent as AccountCli] ?? []) as readonly string[];
  const foreign = overrides.filter((o) => !honoured.includes(o.name));
  if (account.cli !== agent || foreign.length > 0) {
    throw new Error(`Account ${account.name} has overrides ${agent} does not honour: ${foreign.map((o) => o.name).join(', ') || account.cli}`);
  }
  return Object.fromEntries(overrides.map((o) => [o.name, o.value]));
}

export function startExtras(i: StartExtrasInput): StartExtras {
  const profile_env = i.account ? profileEnvFor(i.agent, i.account) : undefined;
  return {
    account_folders: accountFolders(i.accounts),
    ...(profile_env ? { profile_env } : {}),
    ...(i.effort && effortAllowed(i.agent, i.effort) ? { effort: i.effort as EffortLevel } : {}),
  };
}
