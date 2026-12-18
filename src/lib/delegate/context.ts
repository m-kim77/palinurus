/**
 * A delegated run's tool rules, built exactly like the chat's (liveChatToolContext): the same
 * settings, connection, vault and approvals, read again before each model call. What differs is
 * only what §4.3 names: the tabs are the run's lease, the folders its own grant, help goes to the
 * run's waits, it is never unattended, and delegating again is refused.
 */
import { newSessionAllowance, type AutoAllowHook } from '../agent/allow';
import { readerUsageRecorder } from '../agent/ask-tool';
import { liveChatToolContext, type VaultState } from '../agent/chat-tool-context';
import { buildUserTurn } from '../agent/prompt';
import { getToolDefs, type LivePolicy, type ToolContext } from '../agent/tools';
import type { ActivityReporter } from '../activity/activity';
import type { BrowserController } from '../browser/actions';
import type { SnapshotMemo } from '../browser/delta';
import type { TabScope } from '../browser/tabscope';
import type { RightedFolder } from '../files/rights';
import type { IdentityHint } from '../identity/profile';
import type { ChatMessage, ProviderConfig } from '../providers/types';
import { rawRequestSites, type Settings } from '../settings-store';
import { loginIdValues } from '../vault/logins';
import { collectMaskSecrets, expandSecretVariants, type VaultEntry } from '../vault/store';
import type { RunWaits } from './waits';

/** The tabs a run works in, lent for the run's life (workspaces §9). The lender prepares and ends the scope. */
export interface DelegateLease {
  browser: BrowserController;
  tabs?: TabScope;
  activity?: ActivityReporter;
  /** The run's own workspace: tab health issues of its tabs carry it, so the panel shows them on its screen. */
  workspace?: { lane: string; name: string };
}

/** Lends tabs to runs and takes them back. Workspaces implement it. */
export interface DelegateTabs {
  /** `tab`: one of the requester's tabs ("T1"); none: a new tab. `model`: the label of the model the run uses, for the run's lane name. */
  lease(run: string, want: { session: string; tab?: string; model?: string }): Promise<DelegateLease>;
  release(run: string): Promise<void>;
}

/**
 * The values a run must hide: typed into password fields, this run's CAPTCHA answers, every vault
 * secret it was given, and the saved login IDs. Memory only. Saved snippets are not hidden: in the
 * chat they are not secrets either, and only a login's ID is hidden in labels.
 */
export class RunSecrets {
  readonly active = new Set<string>();
  readonly turn = new Set<string>();
  private vault: VaultEntry[] = [];

  /**
   * `parent`: the requesting session's own secrets (values its calls typed into password fields),
   * read live. Those it has at the start are the run's from the start too, so its tools hide them
   * from the model and its record never holds them.
   */
  constructor(private readonly parent?: () => Iterable<string>) {
    for (const s of this.parentValues()) this.active.add(s);
  }

  private parentValues(): string[] {
    try {
      return [...(this.parent?.() ?? [])].filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Remembers the vault's entries: a vault locked later still has its values hidden in what the run keeps. */
  see(entries: readonly VaultEntry[] | undefined): void {
    const fresh = (entries ?? []).filter((e) => e.value && !this.vault.some((v) => v.key === e.key && v.value === e.value));
    if (fresh.length) this.vault = [...this.vault, ...fresh];
  }

  values(): string[] {
    const ids = expandSecretVariants(loginIdValues(this.vault));
    const active = [...this.active, ...this.parentValues()];
    return [...new Set([...collectMaskSecrets({ activeSecrets: active, turnSecrets: this.turn, vault: this.vault }), ...ids])];
  }

  /** The run's own CAPTCHA answers go with it. */
  clear(): void {
    this.turn.clear();
  }
}

export interface RunContextInput {
  provider: ProviderConfig;
  settings: Settings;
  readSettings: () => Promise<Settings>;
  vault: VaultState;
  readVault: () => Promise<VaultState>;
  folders: RightedFolder[];
  readFolders: () => Promise<RightedFolder[]>;
  lease: DelegateLease;
  identity?: IdentityHint[];
  waits: RunWaits;
  secrets: RunSecrets;
  signal: AbortSignal;
  /** Who the run is for the read store and @captures/: its own, so no other run, session or the chat shares them. */
  clientId: string;
  /** The requesting session's own object: counts kept per conversation (resend_request's cap) live under it. */
  conversation: object;
  /** Risky-click questions are forced now (the requester's terminal rules), whatever the setting says. */
  forceConfirm?: () => boolean;
  /** The requester's workspace is locked for saved info (workspaces §3.3). */
  savedInfoLocked?: () => boolean;
  /** Who presses, and where each risky press is recorded (the helper audit). */
  autoAllowHook?: AutoAllowHook;
}

export interface RunContext {
  ctx: ToolContext;
  refresh: (current: ToolContext) => Promise<ToolContext>;
  /** The user turn for a request, as the chat builds it (the leased tab's page). */
  turn: (request: string) => Promise<ChatMessage>;
  offeredTools: string[];
}

/** The vault as a run finds it when it cannot be read: closed. Never the state it last saw. */
const CLOSED: VaultState = { vault: undefined, vaultLocked: true };

export function buildRunContext(input: RunContextInput): RunContext {
  const { lease, waits, secrets } = input;
  const memo: SnapshotMemo = {};
  let current: VaultState = input.vault;
  const readVault = async (): Promise<VaultState> => {
    current = await input.readVault().catch((): VaultState => CLOSED);
    secrets.see(current.vault);
    return current;
  };
  // Not being able to read the parent's folders means none.
  const readFolders = (): Promise<RightedFolder[]> => input.readFolders().catch((): RightedFolder[] => []);
  secrets.see(input.vault.vault);
  const live = liveChatToolContext(
    {
      provider: input.provider,
      browser: lease.browser,
      tabs: lease.tabs,
      signal: input.signal,
      memo,
      conversation: input.conversation,
      clientId: input.clientId,
      identity: input.identity,
      ...(waits.confirmIdentity ? { confirmIdentity: waits.confirmIdentity } : {}),
      captchaNotice: waits.captchaNotice,
      activeSecrets: secrets.active,
      turnSecrets: secrets.turn,
      requestUserAction: waits.requestUserAction,
      ask: waits.ask,
      allowance: newSessionAllowance(),
      activity: lease.activity,
      ...(lease.workspace ? { workspace: lease.workspace } : {}),
      ...(input.forceConfirm ? { forceConfirm: input.forceConfirm } : {}),
      ...(input.savedInfoLocked ? { savedInfoLocked: input.savedInfoLocked } : {}),
      ...(input.autoAllowHook ? { autoAllowHook: input.autoAllowHook } : {}),
    },
    { settings: input.settings, ...input.vault },
    { settings: input.readSettings, vault: readVault },
  );
  /** What a read of the rules finds, failing closed: a vault that cannot be read is locked, the folders none. */
  const policy = async (): Promise<LivePolicy> => {
    const folders = await readFolders();
    try {
      const p = await live.ctx.livePolicy!();
      return { ...p, vaultLocked: p.vaultLocked || !current.vault, folders };
    } catch {
      return { sites: live.ctx.sites, toolGroups: live.ctx.toolGroups, confirm: live.ctx.confirm, vaultLocked: true, rawRequestSites: live.ctx.rawRequestSites, vault: undefined, folders };
    }
  };
  const delegated = (ctx: ToolContext, folders: RightedFolder[], vault: VaultState): ToolContext => ({
    ...ctx,
    folderRights: () => folders,
    vault: vault.vault,
    vaultLocked: vault.vaultLocked,
    // Saved identity profiles only while the vault is open.
    identity: vault.vault ? input.identity : undefined,
    unlockVault: undefined,
    delegated: true,
    // The reader's calls inside a delegated run are the run's usage, not the chat's.
    ...(ctx.reader ? { reader: { ...ctx.reader, recordUsage: readerUsageRecorder('delegate') } } : {}),
    livePolicy: policy,
  });
  const refresh = async (cur: ToolContext): Promise<ToolContext> => {
    const vault = await readVault();
    const folders = await readFolders();
    return delegated(await live.refresh(cur), folders, vault);
  };
  const ctx = delegated(live.ctx, input.folders, input.vault);
  const turn = async (request: string): Promise<ChatMessage> => {
    const browser = lease.tabs?.browser() ?? lease.browser;
    const tabUrl = (await browser.tab().catch(() => undefined))?.url;
    const now = await input.readSettings().catch(() => input.settings);
    const { content, images } = await buildUserTurn({
      browser,
      tabs: lease.tabs,
      tabUrl,
      attachPage: now.autoAttachPage,
      vision: ctx.vision,
      attachments: [],
      text: request,
      memo,
      ...(await readVault()),
      activeSecrets: secrets.active,
      turnSecrets: secrets.turn,
      detail: now.pageDetail,
      rawSites: rawRequestSites(now),
    });
    return { role: 'user', content, images: images.length ? images : undefined };
  };
  return { ctx, refresh, turn, offeredTools: getToolDefs(ctx).map((d) => d.name) };
}
