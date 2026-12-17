/**
 * A delegated run's tool rules, built exactly like the chat's (liveChatToolContext): the same
 * settings, connection, vault and approvals, read again before each model call. What differs is
 * only what §4.3 names: the tabs are the run's lease, the folders its own grant, help goes to the
 * run's waits, it is never unattended, and delegating again is refused.
 */
import { newSessionAllowance } from '../agent/allow';
import { liveChatToolContext, type VaultState } from '../agent/chat-tool-context';
import { buildUserTurn } from '../agent/prompt';
import { getToolDefs, type ToolContext } from '../agent/tools';
import type { ActivityReporter } from '../activity/activity';
import type { BrowserController } from '../browser/actions';
import type { SnapshotMemo } from '../browser/delta';
import type { TabScope } from '../browser/tabscope';
import type { FolderSource } from '../files/store';
import type { IdentityHint } from '../identity/profile';
import type { ChatMessage, ProviderConfig } from '../providers/types';
import { rawRequestSites, type Settings } from '../settings-store';
import { collectMaskSecrets, type VaultEntry } from '../vault/store';
import type { RunWaits } from './waits';

/** The tabs a run works in, lent for the run's life (workspaces §9). The lender prepares and ends the scope. */
export interface DelegateLease {
  browser: BrowserController;
  tabs?: TabScope;
  activity?: ActivityReporter;
}

/** Lends tabs to runs and takes them back. Workspaces implement it. */
export interface DelegateTabs {
  /** `tab`: one of the requester's tabs ("T1"); none: a new tab. */
  lease(run: string, want: { session: string; tab?: string }): Promise<DelegateLease>;
  release(run: string): Promise<void>;
}

/** The values a run must hide: typed into password fields, this run's CAPTCHA answers, and every vault secret it was given. Memory only. */
export class RunSecrets {
  readonly active = new Set<string>();
  readonly turn = new Set<string>();
  private vault: VaultEntry[] = [];

  /** Remembers the vault's secrets: a vault locked later still has its values hidden in what the run keeps. */
  see(entries: readonly VaultEntry[] | undefined): void {
    const known = new Set(this.vault.map((e) => e.value));
    this.vault = [...this.vault, ...(entries ?? []).filter((e) => e.kind === 'secret' && e.value && !known.has(e.value))];
  }

  values(): string[] {
    return collectMaskSecrets({ activeSecrets: this.active, turnSecrets: this.turn, vault: this.vault });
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
  folders: FolderSource[];
  readFolders: () => Promise<FolderSource[]>;
  lease: DelegateLease;
  identity?: IdentityHint[];
  waits: RunWaits;
  secrets: RunSecrets;
  signal: AbortSignal;
}

export interface RunContext {
  ctx: ToolContext;
  refresh: (current: ToolContext) => Promise<ToolContext>;
  /** The user turn for a request, as the chat builds it (the leased tab's page). */
  turn: (request: string) => Promise<ChatMessage>;
  offeredTools: string[];
}

const delegated = (ctx: ToolContext, folders: FolderSource[]): ToolContext => ({ ...ctx, folders, delegated: true });

export function buildRunContext(input: RunContextInput): RunContext {
  const { lease, waits, secrets } = input;
  const memo: SnapshotMemo = {};
  let lastVault: VaultState = input.vault;
  const readVault = async (): Promise<VaultState> => {
    lastVault = await input.readVault().catch(() => lastVault);
    secrets.see(lastVault.vault);
    return lastVault;
  };
  secrets.see(input.vault.vault);
  const live = liveChatToolContext(
    {
      provider: input.provider,
      browser: lease.browser,
      tabs: lease.tabs,
      folders: input.folders,
      signal: input.signal,
      memo,
      conversation: {},
      identity: input.identity,
      ...(waits.confirmIdentity ? { confirmIdentity: waits.confirmIdentity } : {}),
      captchaNotice: waits.captchaNotice,
      activeSecrets: secrets.active,
      turnSecrets: secrets.turn,
      requestUserAction: waits.requestUserAction,
      ask: waits.ask,
      allowance: newSessionAllowance(),
      activity: lease.activity,
    },
    { settings: input.settings, ...input.vault },
    { settings: input.readSettings, vault: readVault },
  );
  let folders = input.folders;
  const refresh = async (current: ToolContext): Promise<ToolContext> => {
    const next = await live.refresh(current);
    folders = await input.readFolders().catch(() => folders);
    return delegated(next, folders);
  };
  const ctx = delegated(live.ctx, folders);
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
