import { allowingConfirm, allowingUpload, type AskChoice, type AutoAllowHook, type SessionAllowance } from './allow';
import { autoAllow } from '../autoallow/store';
import type { ProviderConfig } from '../providers/types';
import { rawRequestSites, readerChoice, sitePolicy, webToolOptions, type Settings } from '../settings-store';
import type { ToolContext } from './tools';

/** What belongs to the running panel (or run) and is passed in as it is. */
type PanelFields = Pick<
  ToolContext,
  | 'browser'
  | 'tabs'
  | 'folders'
  | 'signal'
  | 'memo'
  | 'conversation'
  | 'vault'
  | 'vaultLocked'
  | 'identity'
  | 'activeSecrets'
  | 'turnSecrets'
  | 'activity'
  | 'requestUserAction'
  | 'confirmIdentity'
  | 'captchaNotice'
  | 'unlockVault'
>;

export interface ChatToolContextInput extends PanelFields {
  settings: Settings;
  /** The connection the run uses (it may differ from the saved one for a local server). */
  provider: ProviderConfig;
  /** Asks the user and waits for the answer; a stopped run answers 'deny'. */
  ask: AskChoice;
  /** The chat's "allow this session" answer. */
  allowance: SessionAllowance;
}

const chatAutoAllow = (): AutoAllowHook => ({ by: 'chat', check: (action) => autoAllow.check(action) });

/** The tool rules of a chat run: everything the settings and the connection decide, plus what the caller passes in. */
export function buildChatToolContext(input: ChatToolContextInput): ToolContext {
  const { settings, provider, ask, allowance, ...panel } = input;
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
    confirm: settings.confirmRisky === false ? undefined : allowingConfirm(ask, allowance, undefined, chatAutoAllow()),
    // A resend that can change data is always asked about (or auto-allowed), even with risky-click questions off.
    confirmResend: allowingConfirm(ask, allowance, undefined, chatAutoAllow()),
    // A local file going to a page is always asked about, even with "Ask before clicking pay / buy / delete / send" off.
    confirmUpload: allowingUpload((what) => ask(what, 'upload').then((c) => c !== 'deny'), chatAutoAllow()),
  };
}
