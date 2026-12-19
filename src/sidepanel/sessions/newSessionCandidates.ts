// What the ＋ menu (and the first-start screen) offers for a new session (session-screen §6, ws4-plan D4).
// Pure: the caller reads settings, the helper's hello and the open tabs and passes them in.
import { t } from '../../lib/i18n';
import { ACCOUNT_CLIS, ACCOUNT_ENV_NAMES, MAX_TABS_PER_ACCOUNT, canOpenAccountTab, type Account, type AccountCli } from '../../lib/accounts';
import type { ProtectionStatus } from '../../lib/native/protocol';
import { isProtectionWarning } from '../terminal-protection';

export const CLI_LABELS: Readonly<Record<AccountCli, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  agy: 'agy',
  opencode: 'OpenCode',
};

/** The helper's cap on CLI sessions running at once (ws4-plan §3, question 1). */
export const MAX_CLI_SESSIONS = 8;

/** The id of a CLI's own login: the "기본 계정" every installed CLI has besides the accounts the user added. Account ids cannot contain ':'. */
export const defaultAccountId = (cli: AccountCli): string => `default:${cli}`;

/** A session that is open now: a chat tab on a model connection, or a CLI tab on an account (`defaultAccountId` for the default login). */
export type OpenSession = { kind: 'chat'; providerId: string } | { kind: 'cli'; accountId: string };

export interface CandidateInput {
  /** Settings → terminal on. */
  terminalEnabled: boolean;
  /** The helper is connected and usable. */
  helperPresent: boolean;
  /** Helper agent ids found on this computer (`hello.agents[].id`). Ids that are not account CLIs are ignored. */
  installedClis: readonly string[];
  accounts: readonly Account[];
  providers: readonly { id: string; name: string; model: string }[];
  open: readonly OpenSession[];
  /** The folder protection the helper reported for a CLI's running sessions (the worst one); absent when none was seen. */
  protectionOf?: Readonly<Partial<Record<AccountCli, ProtectionStatus>>>;
}

export interface ModelCandidate {
  providerId: string;
  name: string;
  model: string;
  /** Chat tabs already open on this connection. A model can always be added again. */
  openTabs: number;
}

export interface AccountCandidate {
  cli: AccountCli;
  accountId: string;
  name: string;
  /** "기본 계정", or the first override of the account ("CODEX_HOME=~/.codex-second"); empty for an account without overrides. */
  detail: string;
  openTabs: number;
  disabled: boolean;
  /** Why it is disabled. */
  reason?: string;
}

export interface CliGroup {
  cli: AccountCli;
  label: string;
  accounts: AccountCandidate[];
  /** A folder-protection warning seen on this CLI's running sessions (orange or red only): shown as a sign, explained on hover. */
  protection?: ProtectionStatus;
}

export interface NewSessionCandidates {
  models: ModelCandidate[];
  /** Empty unless the terminal is on, the helper is there, and the CLI is installed. */
  clis: CliGroup[];
}

const isAccountCli = (id: string): id is AccountCli => (ACCOUNT_CLIS as readonly string[]).includes(id);

export function totalLimitReason(): string {
  return t(`터미널은 모두 합쳐 ${MAX_CLI_SESSIONS}개까지 열 수 있습니다`, `Up to ${MAX_CLI_SESSIONS} terminals can be open at once`);
}

export function accountLimitReason(): string {
  return t(`이 계정은 ${MAX_TABS_PER_ACCOUNT}개까지 열 수 있습니다`, `This account can have up to ${MAX_TABS_PER_ACCOUNT} tabs`);
}

function accountDetail(account: Account): string {
  const name = ACCOUNT_ENV_NAMES.find((n) => account.env[n] !== undefined);
  return name ? `${name}=${account.env[name]}` : '';
}

function candidate(cli: AccountCli, accountId: string, name: string, detail: string, open: readonly OpenSession[]): AccountCandidate {
  const openTabs = open.filter((s) => s.kind === 'cli' && s.accountId === accountId).length;
  const totalOpen = open.filter((s) => s.kind === 'cli').length;
  const reason = !canOpenAccountTab(openTabs) ? accountLimitReason() : totalOpen >= MAX_CLI_SESSIONS ? totalLimitReason() : undefined;
  return { cli, accountId, name, detail, openTabs, disabled: reason !== undefined, ...(reason ? { reason } : {}) };
}

export function newSessionCandidates(i: CandidateInput): NewSessionCandidates {
  const models = i.providers.map((p) => ({
    providerId: p.id,
    name: p.name,
    model: p.model,
    openTabs: i.open.filter((s) => s.kind === 'chat' && s.providerId === p.id).length,
  }));
  if (!i.terminalEnabled || !i.helperPresent) return { models, clis: [] };

  const installed = new Set(i.installedClis.filter(isAccountCli));
  const warningOf = (cli: AccountCli) => {
    const seen = i.protectionOf?.[cli];
    return seen && isProtectionWarning(seen.status) ? { protection: seen } : {};
  };
  const clis = ACCOUNT_CLIS.filter((cli) => installed.has(cli)).map<CliGroup>((cli) => ({
    cli,
    label: CLI_LABELS[cli],
    ...warningOf(cli),
    accounts: [
      candidate(cli, defaultAccountId(cli), CLI_LABELS[cli], t('기본 계정', 'Default account'), i.open),
      ...i.accounts.filter((a) => a.cli === cli).map((a) => candidate(cli, a.id, a.name, accountDetail(a), i.open)),
    ],
  }));
  return { models, clis };
}

export function hasCandidates(c: NewSessionCandidates): boolean {
  return c.models.length > 0 || c.clis.length > 0;
}
