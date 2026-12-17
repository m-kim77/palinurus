/**
 * The user's rules as they are now (ToolContext.livePolicy), laid over a run's context. Read at the
 * start of every tool call, before every action (each step of run_steps and fill_form too) and
 * before the page is read back after an action.
 */
import type { LivePolicy, ToolContext } from './tools';
import type { FolderRights } from '../files/rights';
import { savedInfoLocked, withoutSavedInfo } from './saved-info-lock';

/** The user's rules as they are now; undefined when the run has none to read or they cannot be read (the run's own stand). */
export async function readLivePolicy(ctx: ToolContext): Promise<LivePolicy | undefined> {
  return ctx.livePolicy?.().catch(() => undefined);
}

/**
 * The context under the live rules. Risky-action questions turned on since the run began are asked;
 * turned off, the run keeps asking until its rules are read again for the next model call. A vault
 * locked since then, or one that could not be read, gives no entries (no hints, no saved values).
 */
export function underLivePolicy(ctx: ToolContext, live: LivePolicy | undefined): ToolContext {
  const under = underRules(ctx, live);
  // A workspace locked for saved info never gets the live vault back, whatever the vault says.
  return savedInfoLocked(ctx) ? withoutSavedInfo(under) : under;
}

function underRules(ctx: ToolContext, live: LivePolicy | undefined): ToolContext {
  if (!live) return ctx;
  const vault = live.vaultLocked ? undefined : live.vault;
  return {
    ...ctx,
    sites: live.sites,
    toolGroups: live.toolGroups,
    vaultLocked: live.vaultLocked,
    rawRequestSites: live.rawRequestSites,
    confirm: ctx.confirm ?? live.confirm,
    // From the live read only: locked, or a read that could not tell, leaves no entries (never the old ones).
    vault,
    ...(live.folders ? { folderRights: (() => live.folders ?? []) as FolderRights } : {}),
    // A delegated run's saved identity profiles go with its vault.
    ...(ctx.delegated && !vault ? { identity: undefined } : {}),
  };
}

/** The context under the rules read now; the context itself when it has none to read. */
export async function withLatestPolicy(ctx: ToolContext): Promise<ToolContext> {
  return ctx.livePolicy ? underLivePolicy(ctx, await readLivePolicy(ctx)) : ctx;
}
