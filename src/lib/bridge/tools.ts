import { PERSONAL_TOOLS } from '../agent/personal-tools';
import { getToolDefs, type ToolContext } from '../agent/tools';
import { TabScope } from '../browser/tabscope';
import type { ToolDef } from '../providers/types';
import { delegateToolDefs, type DelegateOffer } from './delegate';
import { getVaultStatus, loadVaultEntries, type VaultEntry } from '../vault/store';

/**
 * Left out for MCP clients (Claude Code, Codex): they show tables and search the web themselves,
 * and present_table would tell them the user already sees a table in the side panel.
 */
const LEFT_OUT = new Set(['present_table', 'web_search']);

/** Only getToolDefs' `tabs ? … : …` looks at it: MCP clients always work in the chat's tabs. */
const SOME_TABS = new TabScope([], 0, new Map());

/** Calls that may return images. Other results stay text: a screenshot with every action would be costly for the client. */
export const IMAGE_TOOLS = new Set(['screenshot', 'read_file', 'view_images', 'view_hidden']);

/**
 * The tools an MCP client gets: the chat's (getToolDefs) under the same site limit, vault and
 * tool-group settings, and the delegation tools while there is a connection to delegate to or a
 * run kept. A list for lanes that are all locked for saved info (`savedInfoHidden`) leaves those tools out. The list for before a panel connects (tools.json) is made without `delegate`.
 */
export function bridgeToolDefs(ctx: Pick<ToolContext, 'folderRights' | 'sites' | 'linkCheck' | 'toolGroups' | 'vault' | 'hasVault' | 'vaultLocked' | 'identity' | 'reader'> & { personal?: boolean; delegate?: DelegateOffer; /** Every live session's lane is locked for saved info: the saved-info tools are left out. */ savedInfoHidden?: boolean }): ToolDef[] {
  const defs = getToolDefs({
    folderRights: ctx.folderRights,
    vision: true,
    tabs: SOME_TABS,
    sites: ctx.sites,
    linkCheck: ctx.linkCheck,
    toolGroups: ctx.toolGroups,
    vault: ctx.vault,
    hasVault: ctx.hasVault,
    vaultLocked: ctx.vaultLocked,
    identity: ctx.identity,
    reader: ctx.reader,
    ...(ctx.savedInfoHidden ? { savedInfoLocked: () => true } : {}),
  }).filter((d) => !LEFT_OUT.has(d.name));
  const delegated = ctx.delegate ? delegateToolDefs(ctx.delegate) : [];
  return [...defs, ...(ctx.personal && !ctx.savedInfoHidden ? PERSONAL_TOOLS : []), ...delegated];
}

/** The vault as an MCP call sees it: the open vault's entries, or that one exists but is locked. */
export interface BridgeVault {
  vault?: VaultEntry[];
  vaultLocked: boolean;
}

/**
 * Read for the list the clients are offered and again for each call, so both agree: a locked vault
 * offers fill_saved (and fill_form's saved), and a call of it gets the user to open the vault.
 */
export async function bridgeVault(): Promise<BridgeVault> {
  const entries = await loadVaultEntries().catch(() => null);
  if (entries) return { vault: entries, vaultLocked: false };
  return { vaultLocked: (await getVaultStatus().catch(() => 'empty')) === 'locked' };
}
