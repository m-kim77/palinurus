import { allowingConfirm, allowingUpload, type AskChoice, type AutoAllowHook, type SessionAllowance } from './allow';
import { autoAllow } from '../autoallow/store';
import type { ProviderConfig } from '../providers/types';
import { rawRequestSites, readerChoice, sitePolicy, webToolOptions, type Settings } from '../settings-store';
import type { LivePolicy, ToolContext } from './tools';

/** What belongs to the running panel (or run) and is passed in as it is. */
type PanelFields = Pick<
  ToolContext,
  | 'browser'
  | 'tabs'
  | 'folderRights'
  | 'signal'
  | 'memo'
  | 'conversation'
  | 'vault'
  | 'vaultLocked'
  | 'identity'
  | 'savedInfoLocked'
  | 'activeSecrets'
  | 'turnSecrets'
  | 'activity'
  | 'requestUserAction'
  | 'confirmIdentity'
  | 'captchaNotice'
  | 'unlockVault'
  | 'clientId'
  | 'workspace'
>;

export interface ChatToolContextInput extends PanelFields {
  settings: Settings;
  /** The connection the run uses (it may differ from the saved one for a local server). */
  provider: ProviderConfig;
  /** Asks the user and waits for the answer; a stopped run answers 'deny'. */
  ask: AskChoice;
  /** The chat's "allow this session" answer. */
  allowance: SessionAllowance;
  /**
   * Risky-click questions must be asked whatever the setting says (an assistant terminal is on, or a
   * panel-launched CLI session asked: confirmRiskyInForce). Read each time the rules are built, so
   * before every action through livePolicy.
   */
  forceConfirm?: () => boolean;
  /** Who presses and where each risky press is recorded (an MCP client's delegation: the helper audit). Default: the chat's. */
  autoAllowHook?: AutoAllowHook;
}

const chatAutoAllow = (): AutoAllowHook => ({ by: 'chat', check: (action) => autoAllow.check(action) });

/** A check that cannot be read counts as forced: asking is the safe side. */
const forced = (check?: () => boolean): boolean => {
  if (!check) return false;
  try {
    return check();
  } catch {
    return true;
  }
};

/** The tool rules of a chat run: everything the settings and the connection decide, plus what the caller passes in. */
export function buildChatToolContext(input: ChatToolContextInput): ToolContext {
  const { settings, provider, ask, allowance, forceConfirm, autoAllowHook, ...panel } = input;
  const hook = () => autoAllowHook ?? chatAutoAllow();
  return {
    ...panel,
    vision: !!provider.vision,
    web: webToolOptions(settings),
    sites: sitePolicy(settings),
    toolGroups: settings.toolGroups,
    rawRequestSites: rawRequestSites(settings),
    resendLimits: { perSecond: settings.resendPerSecond, cap: settings.resendCap },
    pageDetail: settings.pageDetail,
    reader: readerChoice(settings, provider),
    confirmEval: (expression) => ask(expression, 'eval').then((c) => c !== 'deny'),
    evalAlwaysAllowed: settings.alwaysAllowEval === true,
    confirm: settings.confirmRisky === false && !forced(forceConfirm) ? undefined : allowingConfirm(ask, allowance, undefined, hook()),
    // A resend that can change data is always asked about (or auto-allowed), even with risky-click questions off.
    confirmResend: allowingConfirm(ask, allowance, undefined, hook()),
    // A local file going to a page is always asked about, even with "Ask before clicking pay / buy / delete / send" off.
    confirmUpload: allowingUpload((what) => ask(what, 'upload').then((c) => c !== 'deny'), hook()),
  };
}

/** The vault as a turn finds it: its entries when open, or whether it is locked. */
export type VaultState = Pick<ToolContext, 'vault' | 'vaultLocked'>;

/** What stays the same for a whole chat run: everything but the settings and the vault. */
export type ChatRunInput = Omit<ChatToolContextInput, 'settings' | 'vault' | 'vaultLocked'>;

export interface LiveChatToolContext {
  /** The rules the run starts with. */
  ctx: ToolContext;
  /**
   * The rules from the latest saved settings and vault state, for runAgent's refresh. When they cannot
   * be read: the last rules it built, or `current` before it built any.
   */
  refresh: (current: ToolContext) => Promise<ToolContext>;
}

/** The live-policy part of a context. */
export function policyOf(ctx: ToolContext): LivePolicy {
  return {
    sites: ctx.sites,
    toolGroups: ctx.toolGroups,
    confirm: ctx.confirm,
    vaultLocked: ctx.vaultLocked,
    rawRequestSites: ctx.rawRequestSites,
    vault: ctx.vault,
  };
}

/**
 * A chat run's tool rules that follow the user: rebuilt from the latest settings and vault state
 * before each model call (refresh), and read again right before each action (livePolicy). The
 * connection and everything of the panel stay the run's own; the browser is the scope's current tab.
 */
export function liveChatToolContext(
  run: ChatRunInput,
  first: { settings: Settings } & VaultState,
  read: { settings: () => Promise<Settings>; vault: () => Promise<VaultState> },
): LiveChatToolContext {
  // Every vault value this run has seen: it only grows, so values stay masked after a lock or a failed read.
  const seenSecrets = new Set<string>();
  const build = (settings: Settings, vault: VaultState): ToolContext => {
    for (const e of vault.vault ?? []) if (e.kind === 'secret' && e.value) seenSecrets.add(e.value);
    return {
      ...buildChatToolContext({ ...run, ...vault, settings, browser: run.tabs?.browser() ?? run.browser }),
      seenSecrets,
      livePolicy,
    };
  };
  const latest = async (): Promise<ToolContext> => build(await read.settings(), await read.vault());
  const livePolicy = async (): Promise<LivePolicy> => policyOf(await latest());
  // A step of a planned request starts from the run's first context: a failed read falls back to the last good one, not to that.
  let lastGood: ToolContext | undefined;
  const refresh = async (current: ToolContext): Promise<ToolContext> => {
    try {
      lastGood = await latest();
      return lastGood;
    } catch {
      return lastGood ?? current;
    }
  };
  return { ctx: build(first.settings, { vault: first.vault, vaultLocked: first.vaultLocked }), refresh };
}
